'use strict';
const assert = require('node:assert/strict');

/* Two exact, pinned-source edits. Public prepare masks and struct layouts stay
 * unchanged. Recheck Parse.prepFlags u8 and both reserved bits on every upgrade.
 */
function patchPragma(input) {
  let text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
  const replace = (before,after) => {
    assert.equal(text.split(before).length-1,1,'pinned pragma patch anchor changed');
    text=text.replace(before,after);
  };
  assert.match(text,/u8 prepFlags;\s*\/\* SQLITE_PREPARE_\* flags \*\//);
  replace('#define SQLITE_PREPARE_MASK     0x3f  /* Mask of public flags */',
    '#define SQLITE_PREPARE_MASK     0x3f  /* Mask of public flags */\n'+
    '#define SQLITE_PREPARE_MSQ_PRAGMA_SYNTAX 0x40 /* Private per-Parse syntax pass */');
  replace('  const PragmaName *pPragma;   /* The pragma */\n\n  if( v==0 ) return;',
    '  const PragmaName *pPragma;   /* The pragma */\n\n'+
    '  /* Only the private PRAGMA preflight can set this bit. Suppress all\n'+
    '  ** PRAGMA work before schema-name/temp/VFS/config actions; the real\n'+
    '  ** Lemon parser must still accept the complete statement and tail. */\n'+
    '  if( pParse->prepFlags & SQLITE_PREPARE_MSQ_PRAGMA_SYNTAX ) return;\n'+
    '  if( v==0 ) return;');
  return Buffer.from(text,'utf8');
}
module.exports={patchPragma};
