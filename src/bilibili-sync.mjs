import path from 'node:path';
import { describeHtml, displayTitle, sha256, writeJson, fail } from './core.mjs';
import { publicSourceUrl } from './source.mjs';
import {
  bilibiliSeriesNeighbors, effectiveBilibiliConfig, publishedBilibiliLinks, renderBilibiliArticle,
  materializeBilibiliImages, compareBilibiliArticle, comparePublishedBilibiliArticle,
  bilibiliImageUrl, normalizeBilibiliHtml,
} from './bilibili.mjs';

export function bilibiliContentHash(article) {
  const description = describeHtml(normalizeBilibiliHtml(article.html));
  description.images = description.images.map(bilibiliImageUrl);
  return sha256(JSON.stringify({ title: article.title, ...description }));
}

const awaitingReview = entry => ['submitting', 'review_pending'].includes(entry?.stage);
const stopBatch = error => /^REGISTRY_/.test(error.code ?? '') ||
  ['AUTH_REQUIRED', 'AUTHOR_MISMATCH', 'WEBSITE_ACCESS_RESTRICTED', 'ARTICLE_LIST_UNCONFIRMED'].includes(error.code);

export function prepareBilibiliSync({ config, registry, articles, item, mode, entry }) {
  const article = articles.get(item.prepared.slug);
  const preserve = mode !== 'draft' && entry && (
    awaitingReview(entry) || entry.sourceHash === article.sourceHash && (mode !== 'apply' || entry.stage !== 'draft')
  );
  const live = effectiveBilibiliConfig(config, registry, articles);
  let links = preserve ? entry.renderedLinks ?? publishedBilibiliLinks(config) : publishedBilibiliLinks(live);
  let addedNeighbor = false;
  if (mode === 'apply' && preserve && entry.stage === 'published') {
    links = { ...links };
    for (const neighbor of bilibiliSeriesNeighbors(article, articles)) {
      if (!neighbor) continue;
      const target = live.articles[neighbor.slug];
      if (target?.published && target.publicUrl && links[neighbor.slug] !== target.publicUrl) {
        links[neighbor.slug] = target.publicUrl;
        addedNeighbor = true;
      }
    }
  }
  const effective = effectiveBilibiliConfig(config, registry, articles, links);
  const render = legacyNavigation => renderBilibiliArticle(article, effective, articles, { legacyNavigation });
  const savedImages = Object.fromEntries(item.assets.map(asset => [asset.key, entry?.images?.[asset.hash]]));
  const materialize = content => {
    try { return { ...content, html: materializeBilibiliImages(content.html, savedImages) }; }
    catch (error) { if (error.code !== 'ASSET_NOT_UPLOADED') throw error; }
  };
  let prepared = render(false);
  let expected = materialize(prepared);
  if (preserve && !addedNeighbor && entry.renderHash && expected && entry.renderHash !== bilibiliContentHash(expected)) {
    const previous = render(true);
    const candidate = materialize(previous);
    if (candidate && entry.renderHash === bilibiliContentHash(candidate)) {
      prepared = previous;
      expected = candidate;
    }
  }
  return { prepared, expected, links };
}

export async function synchronizeBilibili({ config, registry, store, articles, items, mode, editor, output, sourceCommit, report, all }) {
  const readOnly = ['verify', 'inspect', 'reconcile'].includes(mode);
  // Review results provide destinations for both new articles and older neighbors.
  const priority = item => {
    const entry = registry.articles[item.prepared.slug];
    return awaitingReview(entry) ? 0 : entry?.stage === 'published' ? 2 : 1;
  };
  if (mode === 'apply' && all) items = items.toSorted((left, right) => priority(left) - priority(right));

  let authenticated = false;
  const recordPublished = async (entry, url) => {
    entry.stage = 'published';
    entry.publicUrl ??= url;
    delete entry.pending;
    await store.save(registry);
  };

  for (const item of items) {
    const slug = item.prepared.slug;
    const directory = path.join(output, slug);
    let entry = registry.articles[slug];
    const binding = config.articles[slug];
    entry ??= binding?.id ? {
      id: binding.id, stage: binding.published ? 'published' : 'draft', sourceUrl: publicSourceUrl(config, slug),
      ...(binding.publicUrl ? { publicUrl: binding.publicUrl } : {}), images: {},
    } : undefined;
    const render = () => prepareBilibiliSync({ config, registry, articles, item, mode, entry });
    try {
      if (entry?.stage === 'allocating') fail('CREATE_OUTCOME_UNKNOWN', 'An earlier allocation has no confirmed ID. Reconcile it before creating another draft.');
      let published, submission;
      if (awaitingReview(entry)) {
        if (!authenticated) {
          await editor.assertAuthor(config.authorMid);
          authenticated = true;
        }
        const submitted = entry.pending ?? render().expected;
        if (entry.pending && bilibiliContentHash(submitted) !== entry.renderHash) fail('REGISTRY_INVALID', 'Pending content does not match the submitted fingerprint.');
        let target = entry.publicUrl;
        if (!target && submitted && (mode === 'inspect' || mode === 'reconcile')) {
          const knownTitles = Object.entries(registry.articles).flatMap(([key, record]) => {
            const post = articles.get(key);
            return post && record.publicUrl ? [config.articles[key]?.title ?? displayTitle(post.data, config)] : [];
          });
          submission = await editor.inspectUncertainPublication(entry, submitted, knownTitles);
          if (submission.matches.length === 1) target = submission.matches[0].publicUrl;
        }
        if (!target && submitted && mode === 'apply') target = await editor.findPublishedCandidate(submitted.title);
        if (target || !entry.pending) published = await editor.readPublished(target ? { ...entry, publicUrl: target } : entry, config.authorMid);
        if (published && Object.entries(registry.articles).some(([key, other]) => key !== slug && other.publicUrl === published.publicUrl)) {
          fail('REGISTRY_CONFLICT', 'The confirmed public URL is assigned to another article.');
        }
        const validation = published && submitted ? comparePublishedBilibiliArticle(submitted, published) : undefined;
        if (!validation?.ok || bilibiliContentHash(submitted) !== entry.renderHash) {
          report.articles.push({ slug, id: entry.id, status: 'review_pending', ...(validation && { validation }), ...(submission && { submission }) });
          continue;
        }
        if (!readOnly || mode === 'reconcile') await recordPublished(entry, published.publicUrl);
        if (readOnly) {
          report.articles.push({ slug, id: entry.id, status: 'already_current', publicUrl: published.publicUrl, validation });
          continue;
        }
      }

      const { prepared, links, expected: planned } = render();
      let expected = planned;
      if (mode === 'apply' && entry?.stage === 'published' && entry.sourceHash === prepared.sourceHash
          && expected && bilibiliContentHash(expected) === entry.renderHash) {
        report.articles.push({ slug, id: entry.id, status: 'unchanged', publicUrl: entry.publicUrl });
        continue;
      }
      if (!authenticated) {
        await editor.assertAuthor(config.authorMid);
        authenticated = true;
      }
      if (!published && entry?.publicUrl) published = await editor.readPublished(entry, config.authorMid);
      const publicValidation = published && expected ? comparePublishedBilibiliArticle(expected, published) : undefined;
      if (publicValidation?.ok) {
        if (!readOnly) {
          registry.articles[slug] = { ...entry, stage: 'published', publicUrl: entry.publicUrl, sourceHash: prepared.sourceHash, renderHash: bilibiliContentHash(expected), sourceCommit, renderedLinks: links };
          await store.save(registry);
        }
        const editing = mode === 'inspect' ? await editor.inspectPublishedEditing(published) : undefined;
        report.articles.push({ slug, id: entry.id, status: 'already_current', publicUrl: published.publicUrl, validation: publicValidation, ...(editing && { editing }) });
        continue;
      }
      if (mode === 'reconcile') fail('PUBLICATION_NOT_CONFIRMED', 'No matching public publication can be recorded.');
      if (readOnly) {
        if (!entry) { report.articles.push({ slug, status: 'new_article' }); continue; }
        const actual = published ?? (!entry.publicUrl && await editor.readDraft(entry.id));
        const validation = publicValidation ?? (actual && expected ? compareBilibiliArticle(expected, actual) : { ok: false, checks: { uploadedImages: false } });
        await writeJson(path.join(directory, 'verification.json'), validation);
        if (mode === 'inspect' && expected && !entry.publicUrl && entry.stage === 'draft') {
          const publicationForm = await editor.inspectPublication(entry.id, expected);
          const status = publicationForm.validation.ok ? validation.ok ? 'draft_current' : 'preview_current' : 'different';
          report.articles.push({ slug, id: entry.id, status, validation, publicationForm });
          continue;
        }
        const editing = mode === 'inspect' && published ? await editor.inspectPublishedEditing(published) : undefined;
        report.articles.push({ slug, id: entry.id, status: validation.ok ? 'draft_current' : 'different', validation, ...(editing && { editing }) });
        continue;
      }

      const isUpdate = Boolean(entry?.publicUrl);
      if (isUpdate && !published) fail('PUBLISHED_READ_UNCONFIRMED', 'The existing public article was unavailable for update.');
      if (isUpdate && mode !== 'apply') fail('ARTICLE_ALREADY_PUBLISHED', 'The article has an existing public address.');
      if (mode === 'apply' && entry?.stage === 'draft' && !isUpdate) await editor.assertNoDuplicate(prepared.title, entry.id);
      if (!entry) {
        await editor.assertNoDuplicate(prepared.title);
        entry = registry.articles[slug] = {
          id: null, stage: 'allocating', sourceUrl: publicSourceUrl(config, slug), sourceHash: prepared.sourceHash, sourceCommit, images: {},
        };
        await store.save(registry);
        await editor.createDraft(prepared, async id => { entry.id = id; entry.stage = 'draft'; await store.save(registry); });
        if (!entry.id) fail('CREATE_OUTCOME_UNKNOWN', 'The draft ID was not persisted.');
      }
      registry.articles[slug] = entry;
      const onImage = async (hash, url) => {
        entry.images ??= {};
        entry.images[hash] = url;
        await store.save(registry);
      };
      const setRevision = value => Object.assign(entry, {
        sourceHash: prepared.sourceHash, sourceCommit, renderHash: bilibiliContentHash(value), renderedLinks: links,
      });

      if (!isUpdate) {
        const savedCurrent = mode === 'apply' && expected && entry.stage === 'draft'
          && entry.sourceHash === prepared.sourceHash && entry.renderHash === bilibiliContentHash(expected);
        if (!savedCurrent) {
          entry.stage = 'draft';
          await store.save(registry);
          expected = await editor.writeDraft(prepared, item.assets, entry, onImage, directory);
          setRevision(expected);
          await store.save(registry);
        }
        if (mode === 'draft') { report.articles.push({ slug, id: entry.id, status: 'draft_saved' }); continue; }
      }

      let recovery;
      const beforeSubmit = async value => {
        recovery = { ...entry };
        setRevision(value);
        entry.stage = 'submitting';
        entry.pending = { title: value.title, html: value.html };
        await store.save(registry);
      };
      try {
        if (isUpdate) expected = await editor.updatePublished(entry, published, prepared, item.assets, onImage, directory, beforeSubmit);
        else {
          const receipt = await editor.submit(entry, expected, () => beforeSubmit(expected));
          if (receipt?.publicUrl) entry.publicUrl = receipt.publicUrl;
        }
      } catch (error) {
        if (error.code === 'PUBLISH_NOT_SENT' && recovery) {
          registry.articles[slug] = recovery;
          await store.save(registry);
        }
        throw error;
      }
      entry.stage = 'review_pending';
      await store.save(registry);

      const result = { slug, id: entry.id, status: 'review_pending', ...(entry.publicUrl && { publicUrl: entry.publicUrl }) };
      report.articles.push(result);
      if (!entry.publicUrl) continue;
      try {
        const actual = await editor.readPublished(entry, config.authorMid);
        if (actual) {
          result.validation = comparePublishedBilibiliArticle(expected, actual);
          if (result.validation.ok) {
            await recordPublished(entry, actual.publicUrl);
            Object.assign(result, { status: isUpdate ? 'updated' : 'published', publicUrl: entry.publicUrl });
          }
        }
      } catch (error) {
        result.readbackCode = error.code ?? 'PUBLISHED_READ_UNCONFIRMED';
        if (stopBatch(error)) { result.status = 'failed'; result.code = result.readbackCode; break; }
      }
    } catch (error) {
      report.articles.push({ slug, id: entry?.id, status: 'failed', code: error.code ?? 'BILIBILI_SYNC_FAILED' });
      if (stopBatch(error)) break;
    }
  }
}
