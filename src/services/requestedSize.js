'use strict';

// Length by width, in a request or a title: 8x10, 8" x 10", 7'10" x 10', 8 1/2 x 11. Each side is { n, unit }, in inches
// when the text gives a unit.
const NUMBER = '\\d{1,5}(?:\\.\\d{1,3})?(?: \\d\\/\\d)?';
const FEET = `(?:ft|feet|foot|['′’])`;
const INCH = `(?:inches|inch|in|"|″|”|'')`;
const SIDE = `(?:(\\d{1,3}) ?${FEET} ?(${NUMBER}) ?${INCH}|(${NUMBER}) ?(${INCH}|${FEET}|cm|mm)?)`;
const BY = ' ?[x×] ?';
// Not "6 ft x 2 pack" or "4 x 100 ml", and not part of a longer word or number.
const SIZE = new RegExp(`(?<![\\p{L}\\p{N}.])${SIDE}${BY}${SIDE}(?:${BY}${SIDE})?(?![\\p{L}\\p{N}])(?! ?-?(?:packs?|pcs?|pieces?|count|ct|ml|oz|g|kg|lbs?)(?!\\p{L}| of))`, 'gu');
const ANY_CASE = new RegExp(SIZE.source, 'giu');
const MAY_HAVE_SIZE = /[x×]\s?\d/i;
const INCHES = { cm: 1 / 2.54, mm: 1 / 25.4 };
// A screen's pixels are not a length.
const PIXELS = 480;

const tidy = text => text.toLowerCase().replace(/\s+/g, ' ');
const value = text => text.split(' ').reduce((sum, part) => sum + (part.includes('/') ? part.split('/')[0] / part.split('/')[1] : Number(part)), 0);
const inInches = (n, unit) => n * (INCHES[unit] || (new RegExp(`^${FEET}$`).test(unit) ? 12 : 1));

function sizesIn(text) {
  if (!MAY_HAVE_SIZE.test(text)) return [];
  return [...tidy(text).matchAll(SIZE)].map(match => {
    const sides = [];
    for (let i = 1; i < match.length; i += 4) {
      const [feet, inches, number, unit] = match.slice(i, i + 4);
      if (feet) sides.push({ n: Number(feet) * 12 + value(inches), unit: 'ft in' });
      else if (number) sides.push({ n: value(number), unit });
    }
    // "8 x 10 ft": the last unit is for both.
    const last = sides.at(-1).unit;
    return sides.map(({ n, unit = last === 'ft in' ? 'ft' : last }) => (unit === 'ft in' ? { n, unit } : { n: unit ? inInches(n, unit) : n, unit }));
  });
}

const near = (a, b) => Math.abs(a - b) <= 0.01;
// A side without a unit can be inches, feet or centimeters. Rugs are named by about the
// nearest foot: 7'10" x 10' and 7'6" x 9'6" are 8x10.
function sameSide(asked, listed) {
  if (asked.unit && listed.unit) return near(asked.n, listed.n);
  if (!asked.unit && !listed.unit) return near(asked.n, listed.n);
  const [bare, given] = asked.unit ? [listed, asked] : [asked, listed];
  if (given.unit === 'ft in') return given.n - bare.n * 12 <= 4 && bare.n * 12 - given.n <= 6;
  return near(inInches(bare.n, given.unit), given.n) || near(bare.n * 12, given.n);
}

// Every side of the shorter one is in the other, in any order.
function sameSize(asked, listed) {
  const [few, left] = asked.length > listed.length ? [listed, [...asked]] : [asked, [...listed]];
  return few.every(side => {
    const at = left.findIndex(other => (few === asked ? sameSide(side, other) : sameSide(other, side)));
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

// Both give a size, and not the same one. `lengths` are single lengths of the request that the title does not repeat in
// words: "20 inch pillow". One side must be that long, unless the title says 20" elsewhere.
function isAnotherSize(query, title, lengths) {
  const listed = sizesIn(title);
  if (!listed.length) return false;
  const asked = sizesIn(query);
  if (asked.length) return !asked.some(a => listed.some(b => sameSize(a, b)));
  const sides = listed.filter(size => size.some(s => s.unit || s.n < PIXELS)).flat();
  if (!lengths.length || !sides.length) return false;
  const rest = withoutSizes(title);
  return !lengths.some(([n, unit]) => new RegExp(`(?<![\\d.])${Number(n)} ?["″”'′’]`).test(rest) ||
    sides.some(side => sameSide({ n: inInches(Number(n), unit), unit }, side)));
}

const withoutSizes = text => (!MAY_HAVE_SIZE.test(text) ? text : text.replace(/\s+/g, ' ').replace(ANY_CASE, ' '));

module.exports = { isAnotherSize, withoutSizes };
