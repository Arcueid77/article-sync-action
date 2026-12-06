import { fail } from './errors.mjs';
import { publicSourceUrl } from './source.mjs';
import { confirmPublicImages, editorAddress, payloadHash, preparePilotArticle, publishedAddress, sameCsdnMedia, samePilotBody, samePilotOrCsdnMedia } from './publishing-source.mjs';

const stop = code => /^REGISTRY_|^AUTH_|^AUTHOR_|^WEBSITE_ACCESS|^INVENTORY_|^CSDN_DAILY_LIMIT$/.test(code ?? '');
const pending = row => ['submitting', 'review_pending'].includes(row?.stage);

async function verifyPublished(config, address, expected, current, confirmPublic) {
  if (!address) return false;
  if (await confirmPublic(address, expected)) return true;
  if (config.platform !== 'csdn') return false;
  const publicId = publishedAddress(config, address)?.split('/').at(-1);
  const publicCreatorRecord = current.id === publicId && current.published && current.publicAudience;
  const bodyMatches = samePilotBody(expected, current) || (publicCreatorRecord && await sameCsdnMedia(expected, current, config));
  const creatorConfirmed = publicCreatorRecord && bodyMatches;
  console.log(JSON.stringify({
    event: 'csdn_creator_readback', id: current.id, status: current.creatorStatus, state: current.creatorState,
    publicAudience: current.publicAudience, titleMatches: expected.title === current.title,
    bodyMatches, creatorConfirmed: Boolean(creatorConfirmed),
  }));
  return Boolean(creatorConfirmed);
}

export async function synchronizePilot({ config, articles, slugs, registry, store, publisher, confirmPublic, sourceCommit, mode, report }) {
  await publisher.assertAuthor();
  let owned;
  const getOwned = () => owned ??= publisher.inventory();
  const ordered = mode === 'apply'
    ? slugs.toSorted((a, b) => Number(registry.articles[a]?.stage === 'published') - Number(registry.articles[b]?.stage === 'published'))
    : slugs;
  for (const slug of ordered) {
    let row = Object.hasOwn(registry.articles, slug) ? registry.articles[slug] : undefined;
    try {
      const binding = Object.hasOwn(config.mappings, slug) ? config.mappings[slug] : undefined;
      if (binding?.id && row?.id && row.id !== binding.id) fail('REGISTRY_CONFLICT', 'The configured article disagrees with the stored ID.');
      if (!row && binding?.id) row = {
        id: binding.id, stage: binding.publicUrl ? 'published' : 'draft', sourceUrl: publicSourceUrl(config, slug),
        ...(binding.publicUrl && { publicUrl: binding.publicUrl }),
        ...(binding.editorUrl && { editorUrl: editorAddress(config.platform, binding.editorUrl) }),
      };
      let prepared = preparePilotArticle(articles.get(slug), config, articles, registry);
      if (row?.stage === 'allocating') {
        if (mode !== 'verify' || config.platform !== 'csdn' || row.sourceHash !== prepared.sourceHash) {
          fail('CREATE_OUTCOME_UNKNOWN', 'The previous create needs a confirmed ID before retrying.');
        }
        const candidates = (await getOwned()).filter(item => item.title === prepared.title || item.canonical === prepared.sourceUrl);
        if (!candidates.length) {
          const importVerified = await publisher.probeCsdnImport?.(prepared);
          report.push({ slug, status: 'allocation_not_found', ...(importVerified && { importVerified }) });
          continue;
        }
        if (candidates.length !== 1 || !candidates[0].draft || !candidates[0].editorUrl) {
          report.push({ slug, status: 'allocation_unconfirmed', candidates: candidates.length });
          continue;
        }
        const candidate = candidates[0];
        const current = await publisher.read(candidate);
        const exact = samePilotBody(prepared, current);
        const matchesSource = current.markdown?.includes(prepared.sourceUrl) ?? false;
        report.push({ slug, status: exact ? 'draft_current' : 'allocation_unconfirmed', id: candidate.id, editorUrl: candidate.editorUrl, matchesSource });
        continue;
      }
      if (!row) {
        const candidates = (await getOwned()).filter(item => item.title === prepared.title || item.canonical === prepared.sourceUrl);
        if (candidates.length) fail('UNMAPPED_EXISTING_ARTICLE', 'A matching platform article or draft needs an explicit source mapping.');
        if (mode === 'verify') {
          report.push({ slug, status: 'new_article' });
          continue;
        }
      }

      let current;
      if (row) current = await publisher.read(row);
      if (current && current.id !== row.id) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The remote record does not match the stored ID.');
      if (mode === 'apply' && config.platform === 'csdn' && row?.stage === 'draft' &&
          row.sourceHash === prepared.sourceHash && current?.title === prepared.title) {
        // A newly published neighbor may change generated links. Publish the
        // saved draft as approved when its source and saved payload still match.
        const saved = { ...prepared, markdown: current.markdown };
        if (row.payloadHash === payloadHash(saved)) prepared = saved;
      }
      if (mode === 'verify' && !pending(row)) {
        const publicUrl = row.publicUrl ?? current.publicUrl;
        const producerOk = await samePilotOrCsdnMedia(config, prepared, current);
        const publiclyCurrent = await verifyPublished(config, publicUrl, prepared, current, confirmPublic);
        const status = publiclyCurrent ? 'already_current' : producerOk && !publicUrl ? 'draft_current' : 'different';
        report.push({ slug, id: row.id, status, ...(publiclyCurrent && { publicUrl }) });
        continue;
      }
      if (pending(row) && !(mode === 'apply' && config.platform === 'csdn' && row.stage === 'submitting' && row.pending?.publish === true && current?.creatorState === 'draft')) {
        const submitted = row.pending;
        const publicUrl = row.publicUrl ?? current?.publicUrl;
        let candidate = publicUrl;
        if (submitted.publish && !candidate) {
          const matches = (await getOwned()).filter(item => item.title === submitted.title && item.publicUrl);
          const unique = [...new Set(matches.map(item => item.publicUrl))];
          if (unique.length === 1) candidate = unique[0];
        }
        const verified = submitted.publish ? await verifyPublished(config, candidate, submitted, current, confirmPublic) : await samePilotOrCsdnMedia(config, submitted, current);
        if (!verified || !submitted.publish && current?.published === true) {
          report.push({ slug, id: row.id, status: 'review_pending' });
          continue;
        }
        if (mode === 'verify') {
          report.push({ slug, id: row.id, status: submitted.publish ? 'already_current' : 'draft_current', ...(candidate && { publicUrl: candidate }) });
          continue;
        }
        if (candidate && Object.entries(registry.articles).some(([other, item]) => other !== slug && item.publicUrl === candidate)) {
          fail('REGISTRY_CONFLICT', 'The public address is assigned to another source article.');
        }
        row.stage = submitted.publish ? 'published' : 'draft';
        if (submitted.publish) row.publicUrl = candidate;
        delete row.pending;
        await store.save(registry);
        report.push({ slug, id: row.id, status: submitted.publish ? 'published' : 'draft_saved', ...(row.publicUrl && { publicUrl: row.publicUrl }) });
        continue;
      }
      if (pending(row) && mode === 'apply' && config.platform === 'csdn' && row.stage === 'submitting' && row.pending?.publish === true && current?.creatorState === 'draft') {
        row = { ...row, stage: row.publicUrl ? 'published' : 'draft' };
        delete row.pending;
      }

      const publish = mode === 'apply';
      if (!publish && (row?.stage === 'published' || current?.published === true)) {
        report.push({ slug, id: row.id, status: 'already_published', ...(row.publicUrl && { publicUrl: row.publicUrl }) });
        continue;
      }
      if (publish && row?.publicUrl && await verifyPublished(config, row.publicUrl, prepared, current, confirmPublic)) {
        report.push({ slug, id: row.id, status: 'already_current', publicUrl: row.publicUrl });
        continue;
      }
      if (!publish && row?.stage === 'draft' && await samePilotOrCsdnMedia(config, prepared, current)) {
        report.push({ slug, id: row.id, status: 'draft_current' });
        continue;
      }

      await confirmPublicImages(prepared, config);
      const previous = row && { ...row };
      row ??= { id: null, stage: 'allocating', sourceUrl: prepared.sourceUrl };
      const submission = { title: prepared.title, markdown: prepared.markdown, series: prepared.series, publish };
      row.payloadHash = payloadHash(submission);
      row.sourceHash = prepared.sourceHash;
      row.sourceCommit = sourceCommit;
      if (row.id) {
        row.stage = 'submitting';
        row.pending = submission;
      }
      registry.articles[slug] = row;
      await store.save(registry);

      const allocate = async data => {
        if (row.id && row.id !== data.id) fail('REGISTRY_CONFLICT', 'The draft creation returned a different ID.');
        Object.assign(row, data, { stage: 'submitting', pending: submission });
        await store.save(registry);
      };
      let receipt;
      try {
        receipt = await publisher.write(prepared, previous, { publish, current, onAllocated: !previous?.id ? allocate : undefined });
      } catch (error) {
        // The two form errors occur before the final click. A draft may already exist.
        if (!previous && row.id === null && ['EDITOR_UNCONFIRMED', 'EDITOR_ORIGIN_UNCONFIRMED', 'NEW_DRAFT_UNCONFIRMED'].includes(error.code)) {
          // No title or body was entered. Release this unused reservation,
          // so the next attempt repeats duplicate detection.
          delete registry.articles[slug];
          await store.save(registry);
        }
        if (['ASSET_DOWNLOAD', 'ASSET_SIZE', 'ASSET_FORMAT', 'IMAGE_UPLOAD_FAILED', 'IMAGE_UPLOAD_UI_CHANGED',
             'EDITOR_UNCONFIRMED', 'EDITOR_ORIGIN_UNCONFIRMED', 'EDITOR_FORMAT_MISMATCH', 'EDITOR_COPY_UNCONFIRMED',
             'EDITOR_TITLE_MISMATCH', 'PUBLISH_FORM_UNCONFIRMED', 'USER_ACTION_REQUIRED', 'CSDN_DAILY_LIMIT'].includes(error.code)
            && (previous || config.platform === 'csdn' && row.id)) {
          // CSDN pre-submit errors and quota limits leave the existing draft intact and reusable.
          if (previous) registry.articles[slug] = previous;
          else {
            row.stage = 'draft';
            delete row.pending;
          }
          await store.save(registry);
        }
        throw error;
      }
      if (row.id && receipt.id !== row.id) fail('REGISTRY_CONFLICT', 'The publication response changed the ID.');
      row.id = receipt.id;
      if (receipt.editorUrl) row.editorUrl = receipt.editorUrl;
      if (publish && receipt.publicUrl) {
        if (!publishedAddress(config, receipt.publicUrl)) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The publication receipt has an unknown address.');
        if (row.publicUrl && row.publicUrl !== receipt.publicUrl) fail('ARTICLE_IDENTITY_UNCONFIRMED', 'The publication tried to change the original address.');
        row.publicUrl = receipt.publicUrl;
      }
      row.stage = 'review_pending';
      row.pending = submission;
      await store.save(registry);
      owned = undefined;

      const actual = await publisher.read(row);
      const publicUrl = row.publicUrl ?? actual.publicUrl;
      const verified = publish ? await verifyPublished(config, publicUrl, prepared, actual, confirmPublic) : await samePilotOrCsdnMedia(config, prepared, actual) && actual.published !== true;
      if (!verified) {
        report.push({ slug, id: row.id, status: 'review_pending' });
        continue;
      }
      row.stage = publish ? 'published' : 'draft';
      if (publish) row.publicUrl = publicUrl;
      delete row.pending;
      await store.save(registry);
      report.push({ slug, id: row.id, status: publish ? previous?.publicUrl ? 'updated' : 'published' : 'draft_saved', ...(row.publicUrl && { publicUrl: row.publicUrl }) });
    } catch (error) {
      const code = error.code ?? 'SYNC_FAILED';
      report.push({ slug, status: 'failed', code, ...(row?.id && { id: row.id }) });
      if (stop(code)) break;
    }
  }
}
