import {test} from 'node:test';
import assert from 'node:assert/strict';
import {settingsFrom,downloadDefaults,shortcutString} from '../src/collector/download-settings';
test('normalize shortcuts and reject conflicting keys',()=>{
 assert.equal(shortcutString('shift + alt + j'),'Alt+Shift+J');
 assert.equal(shortcutString(''),'');
 for(const k of ['Alt+D','Ctrl+W','Meta+L','D','Shift+D','Alt+Alt+D'])assert.throws(()=>shortcutString(k));
 assert.throws(()=>settingsFrom({shortcuts:{...downloadDefaults.shortcuts,eagle:downloadDefaults.shortcuts.save}}));
});
test('accept valid combinations and reject unknown tokens or paths',()=>{
 assert.deepEqual(settingsFrom(),downloadDefaults);
 for(const template of ['{tite}','../{title}','']) assert.throws(()=>settingsFrom({template}));
 assert.equal(settingsFrom({template:'{prefix}_{seq}'}).template,'{prefix}_{seq}');
});
