import path from 'node:path';
import { describeHtml, displayTitle, sha256, writeJson, fail } from './core.mjs';
import { publicSourceUrl } from './source.mjs';
import { effectiveBilibiliConfig, publishedBilibiliLinks, renderBilibiliArticle, materializeBilibiliImages, compareBilibiliArticle, comparePublishedBilibiliArticle, bilibiliImageUrl, normalizeBilibiliHtml } from './bilibili.mjs';

export function bilibiliContentHash(article) {
  const description = describeHtml(normalizeBilibiliHtml(article.html));
  description.images = description.images.map(bilibiliImageUrl);
  return sha256(JSON.stringify({ title: article.title, ...description }));
}

export async function synchronizeBilibili({ config, registry, store, articles, items, mode, editor, output, sourceCommit, report }) {
  const readOnly = ['verify', 'inspect', 'reconcile'].includes(mode);
  await editor.assertAuthor(config.authorMid);
  for (const item of items) {
    const slug = item.prepared.slug;
    const directory = path.join(output, slug);
    let entry = registry.articles[slug];
    try {
      const article = articles.get(slug);
      const savedRendering = mode !== 'draft' && entry && entry.sourceHash === article.sourceHash
        && (mode !== 'apply' || entry.stage !== 'draft');
      const effective = effectiveBilibiliConfig(config, registry, articles, savedRendering ? entry.renderedLinks : undefined);
      let prepared = renderBilibiliArticle(article, effective, articles);
      let renderedLinks = publishedBilibiliLinks(effective);
      if (entry?.stage === 'allocating') fail('CREATE_OUTCOME_UNKNOWN', 'An earlier allocation has no confirmed ID. Reconcile it before creating another draft.');
      const binding = config.articles[slug];
      entry ??= binding?.id ? { id: binding.id, stage: binding.published ? 'published' : 'draft', sourceUrl: publicSourceUrl(config, slug), ...(binding.publicUrl ? { publicUrl: binding.publicUrl } : {}), images: {} } : undefined;
      const savedImages = Object.fromEntries(item.assets.map(asset => [asset.key, entry?.images?.[asset.hash]]));
      const materialize = content => ({ ...content, html: materializeBilibiliImages(content.html, savedImages) });
      let expected;
      try { expected = materialize(prepared); }
      catch (error) { if (error.code !== 'ASSET_NOT_UPLOADED') throw error; }
      if (savedRendering && entry.renderHash && expected && entry.renderHash !== bilibiliContentHash(expected)) {
        const previousLinks = entry.renderedLinks ?? publishedBilibiliLinks(config);
        const previous = renderBilibiliArticle(article, effectiveBilibiliConfig(config, registry, articles, previousLinks), articles, { legacyNavigation: true });
        const candidate = materialize(previous);
        if (entry.renderHash === bilibiliContentHash(candidate)) {
          prepared = previous;
          expected = candidate;
          renderedLinks = previousLinks;
        }
      }
      let published;
      let submission;
      if (entry?.stage === 'submitting' && !entry.publicUrl && expected && (mode === 'inspect' || mode === 'reconcile')) {
        const knownTitles = Object.entries(registry.articles).flatMap(([slug, record]) => {
          const post = articles.get(slug);
          return post && record.publicUrl ? [config.articles[slug]?.title ?? displayTitle(post.data, config)] : [];
        });
        submission = await editor.inspectUncertainPublication(entry, expected, knownTitles);
        const candidates = submission.matches.filter(item => item.publicUrl);
        if (candidates.length === 1) published = await editor.readPublished({ ...entry, publicUrl: candidates[0].publicUrl }, config.authorMid);
      }
      if (!published && entry && (entry.publicUrl || ['submitting', 'review_pending', 'published'].includes(entry.stage))) published = await editor.readPublished(entry, config.authorMid);
      const publicValidation = published && expected ? comparePublishedBilibiliArticle(expected, published) : undefined;
      if (entry && ['submitting', 'review_pending'].includes(entry.stage)) {
        if (!publicValidation?.ok || bilibiliContentHash(expected) !== entry.renderHash) { report.articles.push({ slug, id: entry.id, status: 'review_pending', ...(publicValidation ? { validation: publicValidation } : {}), ...(submission ? { submission } : {}) }); continue; }
        if (!readOnly || mode === 'reconcile') { entry.stage = 'published'; entry.publicUrl = published.publicUrl; await store.save(registry); }
      }
      if (publicValidation?.ok) {
        if (!readOnly) {
          registry.articles[slug] = { ...entry, stage: 'published', publicUrl: published.publicUrl, sourceHash: prepared.sourceHash, renderHash: bilibiliContentHash(expected), sourceCommit, renderedLinks };
          await store.save(registry);
        }
        const editing = mode === 'inspect' ? await editor.inspectPublishedEditing(entry, config.authorMid, published.title) : undefined;
        report.articles.push({ slug, id: entry.id, status: 'already_current', publicUrl: published.publicUrl, validation: publicValidation, ...(editing ? { editing } : {}) }); continue;
      }
      if (mode === 'reconcile') fail('PUBLICATION_NOT_CONFIRMED', 'No matching public publication can be recorded.');
      if (readOnly) {
        if (!entry) { report.articles.push({ slug, status: 'new_article' }); continue; }
        const actual = published ?? await editor.readDraft(entry.id);
        const validation = expected ? compareBilibiliArticle(expected, actual) : { ok: false, checks: { uploadedImages: false } };
        await writeJson(path.join(directory, 'verification.json'), validation);
        if (mode === 'inspect' && expected && !published && entry.stage === 'draft') {
          const publicationForm = await editor.inspectPublication(entry.id, expected);
          const status = publicationForm.validation.ok ? validation.ok ? 'draft_current' : 'preview_current' : 'different';
          report.articles.push({ slug, id: entry.id, status, validation, publicationForm }); continue;
        }
        report.articles.push({ slug, id: entry.id, status: validation.ok ? 'draft_current' : 'different', validation }); continue;
      }
      if (mode === 'apply' && entry?.stage === 'draft' && !entry.publicUrl) await editor.assertNoDuplicate(prepared.title, entry.id);
      if (!entry) {
        await editor.assertNoDuplicate(prepared.title);
        entry = registry.articles[slug] = { id: null, stage: 'allocating', sourceUrl: publicSourceUrl(config, slug), sourceHash: prepared.sourceHash, sourceCommit, images: {} };
        await store.save(registry);
        await editor.createDraft(prepared, async id => { entry.id = id; entry.stage = 'draft'; await store.save(registry); });
        if (!entry.id) fail('CREATE_OUTCOME_UNKNOWN', 'The draft ID was not persisted.');
      } else { registry.articles[slug] = entry; await store.save(registry); }
      const savedCurrent = mode === 'apply' && expected && entry.stage === 'draft' && entry.sourceHash === prepared.sourceHash && entry.renderHash === bilibiliContentHash(expected);
      if (!savedCurrent) {
        // Before any editor mutation, persist the stage so a failed run resumes the same ID.
        entry.stage = 'draft'; await store.save(registry);
        expected = await editor.writeDraft(prepared, item.assets, entry, async (hash, url) => { entry.images ??= {}; entry.images[hash] = url; await store.save(registry); }, directory);
        Object.assign(entry, { stage: 'draft', sourceHash: prepared.sourceHash, sourceCommit, renderHash: bilibiliContentHash(expected), renderedLinks });
        await store.save(registry);
      }
      if (mode === 'draft') { report.articles.push({ slug, id: entry.id, status: 'draft_saved' }); continue; }
      let receipt;
      try { receipt = await editor.submit(entry, expected, async () => { entry.stage = 'submitting'; await store.save(registry); }); }
      catch (error) {
        if (error.code === 'PUBLISH_NOT_SENT' && entry.stage === 'submitting') { entry.stage = 'draft'; await store.save(registry); }
        throw error;
      }
      // Persist the acknowledgement before attempting a separate public read.
      entry.stage = 'review_pending';
      if (receipt?.publicUrl) entry.publicUrl = receipt.publicUrl;
      await store.save(registry);
      const result = { slug, id: entry.id, status: 'review_pending', ...(entry.publicUrl ? { publicUrl: entry.publicUrl } : {}) };
      if (entry.publicUrl) {
        let actual;
        try { actual = await editor.readPublished(entry, config.authorMid); }
        catch (error) {
          result.readbackCode = error.code ?? 'PUBLISHED_READ_UNCONFIRMED';
          if (['AUTH_REQUIRED', 'AUTHOR_MISMATCH', 'WEBSITE_ACCESS_RESTRICTED'].includes(result.readbackCode)) {
            report.articles.push(result); break;
          }
        }
        if (actual) {
          result.validation = comparePublishedBilibiliArticle(expected, actual);
          if (result.validation.ok) {
            entry.stage = 'published';
            entry.publicUrl = actual.publicUrl;
            await store.save(registry);
            Object.assign(result, { status: 'published', publicUrl: actual.publicUrl });
          }
        }
      }
      report.articles.push(result);
    } catch (error) {
      report.articles.push({ slug, id: entry?.id, status: 'failed', code: error.code ?? 'BILIBILI_SYNC_FAILED' });
      if (/^REGISTRY_/.test(error.code ?? '') || ['AUTH_REQUIRED', 'AUTHOR_MISMATCH', 'WEBSITE_ACCESS_RESTRICTED', 'ARTICLE_LIST_UNCONFIRMED'].includes(error.code)) break;
    }
  }
}
