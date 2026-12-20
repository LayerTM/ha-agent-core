'use strict';

// A stand-in for ImageMagick's `magick SOURCE -resize ... OUT`, found on PATH as the
// real one is. It keeps what the callers depend on, as measured on ImageMagick 7.1.1:
// a source it cannot read is exit 1 and no file; an animated source writes OUT-0,
// OUT-1, ... unless one frame is asked for with `SOURCE[n]`, which writes OUT.

const fs = require('node:fs');
const path = require('node:path');

const SOI = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const EOI = Buffer.from([0xff, 0xd9]);

/** What the stand-in makes of a picture: a JPEG only it could have written. */
const scaled = (bytes) => Buffer.concat([SOI, Buffer.from('scaled '), bytes, EOI]);

const SCRIPT = `#!${process.execPath}
const fs = require('node:fs');
const { scaled } = require(${JSON.stringify(__filename)});
const [source, ...rest] = process.argv.slice(2);
const out = rest.pop();
const [, file, frame] = /^(.*?)(?:\\[(\\d+)\\])?$/.exec(source);
const bytes = fs.readFileSync(file);
const animated = bytes.toString('latin1', 0, 4) === 'GIF8';
const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9;
if (!animated && !jpeg) {
  console.error('magick: insufficient image data in file');
  process.exit(1);
}
if (animated && frame === undefined) {
  for (const n of [0, 1]) fs.writeFileSync(out.replace(/\\.jpg$/, '-' + n + '.jpg'), scaled(bytes));
} else fs.writeFileSync(out, scaled(bytes));
`;

/** Puts the stand-in first on this process's PATH, from `dir`. */
function installMagick(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'magick'), SCRIPT, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
}

module.exports = { installMagick, scaled };
