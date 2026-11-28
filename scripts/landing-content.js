/**
 * Content for the generated landing pages.
 *
 * The rule every page here follows: it must say something the other 279
 * cannot. A subject page carries the arithmetic that decides whether the
 * detector can find faces in that kind of photo at all; a document page
 * carries the fields that identify the holder of that specific document; a
 * platform page carries what that platform does to an uploaded file. All of
 * the numbers are computed from the same modules the running tool uses, so
 * the advice cannot drift from the behaviour.
 *
 * Returns escaped HTML fragments plus the plain strings the <head> needs.
 */

import { escapeHtml, fill, fillPlain } from './render-utils.js';
import {
  SUBJECTS, DOCUMENTS, PLATFORMS, TOOL_PRESET,
  toolSlug, subjectSlug, documentSlug, platformSlug,
} from './landing-pages.js';
import { INPUT_SIZE, MIN_FACE_PX } from '../assets/js/yunet.js';
import { blocksAcross, blurRadius, DEFAULT_BLOCKS } from '../assets/js/redact.js';

// ---------------------------------------------------------------------------
// Fragment helpers
// ---------------------------------------------------------------------------

function section(heading, body) {
  return [
    `        <h2 class="mt-10 text-xl font-bold">${escapeHtml(heading)}</h2>`,
    body,
  ].join('\n');
}

function paragraph(text) {
  return `        <p class="mt-3 text-pretty leading-relaxed text-ink-700 dark:text-ink-300">${escapeHtml(text)}</p>`;
}

function bullets(items) {
  return [
    '        <ul class="mt-3 space-y-2" role="list">',
    ...items.map(
      (item) =>
        `          <li class="flex gap-2.5 text-ink-700 dark:text-ink-300"><span aria-hidden="true" class="mt-1.5 h-1.5 w-1.5 flex-none rounded-full bg-veil-500"></span><span>${escapeHtml(item)}</span></li>`,
    ),
    '        </ul>',
  ].join('\n');
}

/** A two-column facts table. Rows are [label, value] pairs. */
function factTable(caption, rows) {
  return [
    '        <div class="mt-4 overflow-x-auto">',
    '          <table class="w-full text-start text-sm">',
    `            <caption class="sr-only">${escapeHtml(caption)}</caption>`,
    '            <tbody>',
    ...rows.map(
      ([label, value]) =>
        '              <tr class="border-b border-ink-200 last:border-0 dark:border-ink-800">' +
        `<th scope="row" class="py-2 pe-4 text-start font-medium text-ink-600 dark:text-ink-300">${escapeHtml(label)}</th>` +
        `<td class="py-2 font-mono tabular-nums text-ink-900 dark:text-ink-100">${escapeHtml(value)}</td></tr>`,
    ),
    '            </tbody>',
    '          </table>',
    '        </div>',
  ].join('\n');
}

/** The settings this page recommends, as a block the reader can copy. */
function settingsBox(dict, rows) {
  return [
    '        <div class="card mt-4">',
    `          <p class="text-sm font-bold">${escapeHtml(dict['landing.settingsHeading'])}</p>`,
    '          <dl class="mt-3 grid gap-2 sm:grid-cols-2">',
    ...rows.map(
      ([label, value]) =>
        '            <div class="flex items-baseline justify-between gap-3 border-b border-ink-200 pb-1.5 dark:border-ink-800">' +
        `<dt class="text-sm text-ink-600 dark:text-ink-300">${escapeHtml(label)}</dt>` +
        `<dd class="font-mono text-sm font-semibold tabular-nums">${escapeHtml(value)}</dd></div>`,
    ),
    '          </dl>',
    '        </div>',
  ].join('\n');
}

/** A callout whose tone matches how well this page's advice is going to go. */
function callout(tone, text) {
  const cls = tone === 'ok' ? 'note note-ok' : tone === 'warn' ? 'note note-warn' : 'notice';
  return `        <p class="${cls} mt-4">${escapeHtml(text)}</p>`;
}

function steps(dict) {
  return [
    section(dict['landing.stepsHeading'], [
      '        <ol class="mt-3 grid gap-2" role="list">',
      ...[1, 2, 3, 4].map(
        (n) =>
          `          <li class="card text-sm text-ink-700 dark:text-ink-300">${escapeHtml(dict[`landing.step${n}`])}</li>`,
      ),
      '        </ol>',
    ].join('\n')),
  ].join('\n');
}

function faqBlock(dict, pairs) {
  if (pairs.length === 0) return '';
  return [
    `        <h2 class="mt-10 text-xl font-bold">${escapeHtml(dict['common.faq'])}</h2>`,
    '        <div class="mt-3 space-y-2">',
    ...pairs.flatMap((pair) => [
      '          <details class="card">',
      `            <summary class="cursor-pointer text-sm font-semibold">${escapeHtml(pair.question)}</summary>`,
      `            <p class="mt-3 border-t border-ink-200 pt-3 text-sm leading-relaxed text-ink-600 dark:border-ink-800 dark:text-ink-300">${escapeHtml(pair.answer)}</p>`,
      '          </details>',
    ]),
    '        </div>',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// The detection arithmetic — the fact that differentiates every subject page
// ---------------------------------------------------------------------------

/**
 * Work out whether this subject's faces are findable, and by how much.
 *
 * The result that makes these pages worth reading: because the detector
 * always works at a fixed 640x640, the face size it actually sees depends
 * only on the *fraction* of the frame a face occupies — the source resolution
 * cancels out completely. A 48-megapixel phone and a 5-megapixel one produce
 * exactly the same model-space face from the same vantage point. That is the
 * opposite of most people's intuition, and it is why "just use a better
 * camera" is not advice this site gives.
 */
export function detectionFacts(id) {
  const subject = SUBJECTS[id];
  const facePx = Math.round(subject.width * subject.faceFraction);
  // scale = INPUT_SIZE / longEdge, and facePx = longEdge * fraction, so the
  // long edge cancels. Written out rather than simplified so the cancellation
  // is visible to whoever reads this next.
  const scale = INPUT_SIZE / subject.width;
  const modelPx = Math.round(facePx * scale * 10) / 10;

  const verdict = modelPx < 12 ? 'no' : modelPx < 24 ? 'marginal' : 'yes';
  return { ...subject, facePx, modelPx, verdict, floor: MIN_FACE_PX };
}

// ---------------------------------------------------------------------------
// Family renderers
// ---------------------------------------------------------------------------

function toolPage(dict, id) {
  const name = dict[`tool.${id}.name`];
  const [style, strength] = TOOL_PRESET[id].split(':');
  const s = Number(strength);

  const settings = [[dict['redact.heading'], dict[`redact.style.${style}`]]];
  if (style === 'pixelate') settings.push([dict['redact.strength'], fillPlain(dict['redact.blocksLabel'], { count: blocksAcross(s) })]);
  else if (style === 'blur') settings.push([dict['redact.strength'], fillPlain(dict['redact.radiusLabel'], { px: blurRadius(400, 400, s) })]);

  const body = [
    paragraph(dict[`tool.${id}.intro`]),
    section(dict['landing.tool.whenHeading'], paragraph(dict[`tool.${id}.when`])),
    section(dict['landing.tool.howHeading'], paragraph(dict[`tool.${id}.how`])),
    settingsBox(dict, settings),
    steps(dict),
  ].join('\n');

  return {
    title: dict[`tool.${id}.title`],
    description: dict[`tool.${id}.description`],
    heading: name,
    preset: TOOL_PRESET[id],
    body,
    faqs: [
      { question: dict['faq.q1'], answer: dict['faq.a1'] },
      { question: dict['faq.q2'], answer: dict['faq.a2'] },
    ],
  };
}

function subjectPage(dict, id) {
  const name = dict[`subject.${id}.name`];
  const facts = detectionFacts(id);

  const table = factTable(dict['landing.subject.factsCaption'], [
    [dict['landing.subject.factWidth'], `${facts.width} px`],
    [dict['landing.subject.factFace'], `${facts.facePx} px`],
    [dict['landing.subject.factModelPx'], `${facts.modelPx} px`],
    [dict['landing.subject.factFloor'], `${facts.floor} px`],
    [dict['landing.subject.factThreshold'], facts.threshold.toFixed(2)],
  ]);

  const tone = facts.verdict === 'yes' ? 'ok' : facts.verdict === 'marginal' ? 'warn' : 'notice';
  const verdictKey = {
    yes: 'landing.subject.findableYes',
    marginal: 'landing.subject.findableMarginal',
    no: 'landing.subject.findableNo',
  }[facts.verdict];

  // Small faces are not helped by a softer style, so the recommendation
  // follows the arithmetic rather than being the same on every page.
  const style = facts.verdict === 'no' ? 'bar' : 'blur';

  const body = [
    paragraph(dict[`subject.${id}.intro`]),
    section(dict['landing.subject.factsHeading'], [
      table,
      callout(tone, dict[verdictKey]),
    ].join('\n')),
    section(dict['landing.subject.mathHeading'], paragraph(dict['landing.subject.mathBody'])),
    settingsBox(dict, [
      [dict['redact.heading'], dict[`redact.style.${style}`]],
      [dict['det.threshold'], facts.threshold.toFixed(2)],
      [dict['redact.strength'], fillPlain(dict['redact.radiusLabel'], { px: blurRadius(facts.facePx, facts.facePx, 0.5) })],
    ]),
    steps(dict),
  ].join('\n');

  return {
    title: fillPlain(dict['landing.subject.titleTemplate'], { name }),
    description: fillPlain(dict['landing.subject.descriptionTemplate'], { name, model: String(facts.modelPx) }),
    heading: fillPlain(dict['landing.subject.headingTemplate'], { name }),
    preset: `${style}:0.5`,
    body,
    faqs: [
      { question: dict['faq.q5'], answer: dict['faq.a5'] },
      { question: dict['faq.q2'], answer: dict['faq.a2'] },
    ],
  };
}

function documentPage(dict, id) {
  const name = dict[`document.${id}.name`];
  const doc = DOCUMENTS[id];

  const fieldItems = doc.fields.map((field) => dict[`field.${field}`]);

  const body = [
    paragraph(dict[`document.${id}.intro`]),
    section(dict['landing.document.fieldsHeading'], [
      paragraph(dict['landing.document.fieldsIntro']),
      bullets(fieldItems),
      doc.carriesPhoto ? callout('warn', dict['landing.document.photoNote']) : '',
    ].filter(Boolean).join('\n')),
    section(dict['landing.document.whyBarHeading'], paragraph(dict['landing.document.whyBarBody'])),
    settingsBox(dict, [
      [dict['redact.heading'], dict['redact.style.bar']],
      [dict['out.format'], 'PNG'],
    ]),
    steps(dict),
  ].join('\n');

  return {
    title: fillPlain(dict['landing.document.titleTemplate'], { name }),
    description: fillPlain(dict['landing.document.descriptionTemplate'], { name, count: String(doc.fields.length) }),
    heading: fillPlain(dict['landing.document.headingTemplate'], { name }),
    preset: 'bar:0.5',
    body,
    faqs: [
      { question: dict['faq.q2'], answer: dict['faq.a2'] },
      { question: dict['faq.q3'], answer: dict['faq.a3'] },
    ],
  };
}

function platformPage(dict, id) {
  const name = dict[`platform.${id}.name`];
  const p = PLATFORMS[id];

  const table = factTable(dict['landing.platform.factsCaption'], [
    [dict['landing.platform.factStrips'], p.stripsExif ? dict['landing.platform.stripsYes'] : dict['landing.platform.stripsNo']],
    [dict['landing.platform.factMaxEdge'], `${p.maxEdge} px`],
    [dict['landing.platform.factFormat'], p.format.toUpperCase()],
  ]);

  const body = [
    paragraph(dict[`platform.${id}.intro`]),
    section(dict['landing.platform.factsHeading'], [
      table,
      paragraph(p.stripsExif ? dict['landing.platform.stripsYesBody'] : dict['landing.platform.stripsNoBody']),
      paragraph(fill(dict['landing.platform.sizeBody'], { maxEdge: p.maxEdge })),
    ].join('\n')),
    settingsBox(dict, [
      [dict['redact.heading'], dict['redact.style.blur']],
      [dict['out.format'], p.format.toUpperCase()],
      [dict['landing.platform.factMaxEdge'], `${p.maxEdge} px`],
    ]),
    steps(dict),
  ].join('\n');

  return {
    title: fillPlain(dict['landing.platform.titleTemplate'], { name }),
    description: fillPlain(dict['landing.platform.descriptionTemplate'], { name }),
    heading: fillPlain(dict['landing.platform.headingTemplate'], { name }),
    preset: 'blur:0.5',
    body,
    faqs: [
      { question: dict['faq.q3'], answer: dict['faq.a3'] },
      { question: dict['faq.q1'], answer: dict['faq.a1'] },
    ],
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const RENDERERS = { tool: toolPage, subject: subjectPage, document: documentPage, platform: platformPage };

/**
 * Build one landing page's content.
 *
 * Throws on an unknown family rather than returning an empty page, because a
 * silently blank landing page is indistinguishable from a working one in a
 * build log that only counts files.
 */
export function landingContent(dict, family, id) {
  const render = RENDERERS[family];
  if (!render) throw new Error(`unknown landing family "${family}"`);

  const page = render(dict, id);
  page.body = [page.body, faqBlock(dict, page.faqs)].filter(Boolean).join('\n');
  return page;
}

/** The short name used in link lists and breadcrumbs. */
export function pageName(dict, family, id) {
  return dict[`${family}.${id}.name`];
}

/** Resolve a slug for any family, so link builders need one import. */
export function slugFor(family, id, code) {
  switch (family) {
    case 'tool': return toolSlug(id, code);
    case 'subject': return subjectSlug(id, code);
    case 'document': return documentSlug(id, code);
    case 'platform': return platformSlug(id, code);
    default: throw new Error(`unknown family "${family}"`);
  }
}

export { DEFAULT_BLOCKS };
