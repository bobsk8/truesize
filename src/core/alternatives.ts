/**
 * Well-known lighter options for heavy packages. Shown in the hover only, as a
 * hint, never as a warning. Kept short and uncontroversial on purpose.
 */
export const ALTERNATIVES: Record<string, string> = {
  moment: '`dayjs` (same API style, ~2 kB) or `date-fns` (tree-shakable)',
  'moment-timezone': '`Intl.DateTimeFormat` with `timeZone`, or `dayjs` + timezone plugin',
  lodash: '`lodash-es` (tree-shakable) or `es-toolkit`',
  underscore: '`es-toolkit` or native array/object methods',
  axios: 'native `fetch`, or `ky` for a small wrapper',
  'node-fetch': 'native `fetch` (Node 18+ and all browsers)',
  'cross-fetch': 'native `fetch` (Node 18+ and all browsers)',
  uuid: '`crypto.randomUUID()` (built into browsers and Node 19+)',
  classnames: '`clsx` (same API, smaller)',
  bluebird: 'native `Promise`',
  jquery: 'native DOM APIs (`querySelector`, `fetch`, `classList`)',
  'left-pad': '`String.prototype.padStart`',
  qs: '`URLSearchParams` for simple query strings',
  'query-string': '`URLSearchParams` for simple query strings',
  'core-js': 'raise your browserslist targets so fewer polyfills ship',
  'object-assign': '`Object.assign` / spread syntax',
  'es6-promise': 'native `Promise`',
  chalk: '`picocolors` (smaller, same idea)',
  'date-fns-tz': '`Intl.DateTimeFormat` with `timeZone`',
  numeral: '`Intl.NumberFormat`',
  'deep-equal': '`dequal`',
  immutable: '`immer` for immutable updates with plain objects',
};
