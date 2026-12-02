// 入口：装配各面板模块，然后读一次词表、设置与今日账。
import './js/core.js';
import './js/add-words.js';
import { refreshToday } from './js/today-panel.js';
import { loadEntries } from './js/vocab-list.js';
import { loadSettings, setVocabFileReload, setPanelsReload } from './js/settings-panel.js';
import { initSync } from './js/sync-ui.js';

// 设置里换了词表路径，词表面板的数据就过期了——把重新读取接进去。
setVocabFileReload(loadEntries);
// 保存设置后让今日面板重新对一遍账：换了模型，周末那一段判词走的就是它。
setPanelsReload(() => refreshToday());
// 同步把远端那一版落进本机时，列表与今日账都跟着重读一次。
initSync({ reloadVocab: () => Promise.all([loadEntries(), refreshToday()]) });

await Promise.all([loadEntries(), loadSettings(), refreshToday()]);
