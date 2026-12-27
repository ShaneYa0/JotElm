const { Plugin, Modal, Menu, Notice, FuzzySuggestModal, Component, ItemView, FileView, Platform, TFile, TFolder, getAllTags, setIcon, moment } = require("obsidian");
const { PluginSettingTab, Setting, editorInfoField, setTooltip, getLanguage } = require("obsidian");

// Language is a per-device preference, never part of a note or a check-in record.
const LANGUAGE_KEY = "roadmap-journal:language";
let uiEnglish = false;
function t(zh,en) { return uiEnglish ? en : zh; }

function useLanguage(value) {
  const choice = value === "zh" || value === "en" ? value : "auto";
  const locale = choice === "auto"
    ? (typeof getLanguage === "function" ? getLanguage() : globalThis.document?.documentElement?.lang || "zh")
    : choice;
  uiEnglish = !/^zh(?:$|[-_])/i.test(locale);
  return choice;
}

function renderLanguageSetting(tab) {
  const plugin = tab.toolbar.plugin;
  new Setting(tab.containerEl)
    .setName(t("界面语言 / Language","Language / 界面语言"))
    .setDesc(t("仅更改本机此仓库中的 JotElm 界面，保留已有笔记和文件夹名称。",
      "Applies to JotElm in this vault on this device. Existing notes and folder names stay unchanged."))
    .addDropdown(dropdown => dropdown.addOptions({auto:t("跟随 Obsidian","Follow Obsidian"),zh:"简体中文",en:"English"})
      .setValue(plugin.language || "auto")
      .onChange(value => {
        plugin.app.saveLocalStorage(LANGUAGE_KEY,value);
        const previous = uiEnglish;
        plugin.language = useLanguage(value);
        tab.display();
        if (previous !== uiEnglish) plugin.renderLanguage();
      }));
}

function weekdayLabel(i,short=false) {
  if (uiEnglish) return short ? "MTWTFSS"[i] : ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"][i];
  return (short ? "" : "周")+"一二三四五六日"[i];
}
function actionLabel(action) {
  return uiEnglish ? ({"记进展":"Log progress","补判断":"Add insight","更新下一步":"Update next step"}[action] || action) : action;
}

// Keep registered IDs, shortcuts and callbacks stable when the language changes.
function localizedCommand(plugin,options) {
  const {name} = options;
  const title = name();
  const command = plugin.addCommand({...options,name:title});
  if (!command?.name || !plugin.languageUpdates) return;
  const prefix = command.name.endsWith(title) ? command.name.slice(0,-title.length) : "";
  plugin.languageUpdates.push(() => { command.name = prefix + name(); });
}
function localizedRibbon(plugin,icon,name,callback) {
  const el = plugin.addRibbonIcon(icon,name(),callback);
  if (el?.setAttr) plugin.languageUpdates?.push(() => el.setAttr("aria-label",name()));
}

const JOURNALS = "日记";
const NOTES = "03 资源";
const sectionLabels = new Map([
  ["判断记录","Insights"],["进展与决定","Progress and decisions"],
  ["打卡记录","Check-ins"],["随手记","Quick notes"]
]);

// Reuse an existing journal across language changes. Do not rename or migrate vault data.
function journalDirectory(vault,date) {
  const folders = [JOURNALS,"Journal"];
  return folders.find(path => vault.getAbstractFileByPath(path+"/"+date+".md") instanceof TFile) ||
    folders.find(path => vault.getAbstractFileByPath(path) instanceof TFolder) || t(JOURNALS,"Journal");
}
function nextField(fm) {
  return ["下一步","next","nextaction"].find(key => Object.hasOwn(fm,key)) ||
    Object.keys(fm).find(key => /^next(?:[-_ ]?action)?$/i.test(key)) ||
    (Object.hasOwn(fm,"类型") ? "下一步" : Object.hasOwn(fm,"type") ? "next" : t("下一步","next"));
}
const dayFormat = "YYYY-MM-DD";

function stamp() {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return "sj-" + Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
}

function sectionBounds(lines, name) {
  const pair = [...sectionLabels].find(([zh,en]) => name === zh || name === en);
  const headings = (pair || [name]).map(label => label.toLowerCase());
  let start = -1;
  let fence = "";
  for (let i = 0; i < lines.length; i++) {
    const mark = lines[i].match(/^ {0,3}(\x60{3,}|~{3,})/);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1].startsWith(fence)) fence = "";
      continue;
    }
    if (fence || !/^#{1,2}\s/.test(lines[i])) continue;
    if (start >= 0) return {start, end:i};
    if (lines[i].startsWith("##") && headings.includes(lines[i].slice(2).trim().toLowerCase())) start = i + 1;
  }
  return {start, end:lines.length};
}

function appendSection(source, name, block) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const {start,end} = sectionBounds(lines,name);
  if (start < 0) {
    const heading = uiEnglish ? sectionLabels.get(name) || name : name;
    return source.trimEnd() + eol + eol + "## " + heading + eol + eol + block.replace(/\n/g,eol) + eol;
  }
  let pos = end;
  while (pos > start && !lines[pos-1].trim()) pos--;
  lines.splice(pos,0,...(pos === start ? [""] : []),...block.split("\n"));
  return lines.join(eol);
}

function latestEntry(source, heading) {
  if (heading === "进展与决定") {
    const last = projectTimeline(source)[0];
    return last ? [last.when,last.text].filter(Boolean).join(" · ") : "";
  }
  const lines = source.split(/\r?\n/);
  const {start,end} = sectionBounds(lines,heading);
  if (start < 0) return "";
  const entries = lines.slice(start,end).join("\n").trim().split(/(?:^|\n)- /);
  return entries.map(s => s.trim()).filter(Boolean).pop() || "";
}

// Keep line numbers in the original Markdown so any entry can open at its source.
function projectTimeline(source) {
  const lines = source.split(/\r?\n/);
  const entries = [];
  let active = false, fence = "", entry;
  const finish = () => {
    if (!entry) return;
    entry.text = entry.text.trim();
    if (entry.text) entries.push(entry);
    entry = null;
  };
  for (let i=0;i<lines.length;i++) {
    const line = lines[i];
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})/);
    if (marker) {
      if (!fence) { finish(); fence=marker[1]; }
      else if (marker[1].startsWith(fence)) fence="";
      continue;
    }
    if (fence) continue;
    if (/^#{1,2}\s/.test(line)) {
      finish();
      active = /^##\s+(?:进展与决定|Progress and decisions)\s*$/i.test(line);
      continue;
    }
    if (!active) continue;
    if (!line.trim() || /^#{3,6}\s/.test(line)) { finish(); continue; }
    const list = /^[-+*]\s+/.test(line);
    if (list) finish();
    if (!entry) {
      const body = line.replace(/^[-+*]\s+/,"");
      const stamp = body.match(/^\[?(\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?)\]?(?:\s*[·•—|]\s*|\s+|$)/);
      const when = stamp && validCheckinDate(stamp[1].slice(0,10)) ? stamp[1].replace("T"," ") : "";
      entry = {line:i,when,text:when ? body.slice(stamp[0].length) : body};
    } else entry.text += "\n"+line.trim();
  }
  finish();
  return entries.reverse().sort((a,b)=>b.when.localeCompare(a.when));
}

// Keep legacy internal project IDs so existing commands, folders and saved places still work.
function selectNewItem(app,file) {
  for (const leaf of app.workspace.getLeavesOfType(CHECKIN_REPORT)) {
    const panel=leaf.view?.panels?.get("project");
    if (!panel) continue;
    panel.pendingFile=file;
    panel.query=panel.filter=panel.labelFilter="";
  }
}
const ITEM_TYPE = /^(项目|事项|project|item)$/i;
const ITEM_GROUPS = ["long","short"];
// Read old life logs in place without offering that group for new items.
const STORED_ITEM_GROUPS = [...ITEM_GROUPS,"life"];
const ITEM_CATEGORIES = ["work","study","fun","travel","life"];
const ITEM_LABELS = {
  long:["长期主线","Long-term"],short:["短期目标","Short-term"],life:["生活记录","Life log"],
  ended:["已结束","Finished"]
};
const CATEGORY_LABELS = {
  work:["工作","Work"],study:["学习","Study"],fun:["娱乐","Fun"],travel:["旅行","Travel"],
  life:["生活","Life"]
};
const LABEL_DEFAULTS = {
  Development:["开发","Development","code-xml","#2879dd"],
  Product:["产品","Product","package","#7951cb"],
  Design:["设计","Design","palette","#da4987"],
  Operations:["运营","Operations","chart-no-axes-combined","#df7b17"],
  Growth:["成长","Growth","sprout","#20945f"],
  Personal:["个人","Personal","user-round","#0a9399"]
};
const LABEL_COLORS = ["#2879dd","#7951cb","#da4987","#df7b17","#20945f","#0a9399","#d54848","#847151","#66758a"];
const LABEL_ICONS = [
  "tag","code-xml","package","palette","chart-no-axes-combined","sprout","user-round","briefcase-business",
  "folder","rocket","bug","terminal","database","globe","git-branch","layers",
  "pen-line","book-open","graduation-cap","lightbulb","file-text","calendar-check","target","flag",
  "users","message-circle","heart","star","coffee","gamepad-2","map-pin","house"
];
const labelName = label => label.name || t(...(LABEL_DEFAULTS[label.id] || CATEGORY_LABELS[label.id]));
const labelKey = name => name.trim().normalize("NFKC").toLowerCase();
function defaultItemLabels() {
  const labels=Object.entries(LABEL_DEFAULTS).map(([id,[,,icon,color]])=>({id,icon,color}));
  const icons=["briefcase-business","graduation-cap","gamepad-2","map-pin","coffee"];
  // Existing categories stay visible on the items that explicitly used them.
  ITEM_CATEGORIES.forEach((id,i)=>labels.push({id,legacy:true,icon:icons[i],color:LABEL_COLORS[i]}));
  return {version:1,labels,removed:[]};
}
function validLabelLibrary(value) {
  if (value?.version!==1 || !Array.isArray(value.labels) || !Array.isArray(value.removed)) return false;
  const ids=new Set(value.removed);
  for (const label of value.labels) {
    if (!label || typeof label.id!=="string" || !label.id || ids.has(label.id) ||
        !LABEL_ICONS.includes(label.icon) || !/^#[0-9a-f]{6}$/i.test(label.color) ||
        (label.name!=null ? typeof label.name!=="string" || !label.name.trim() :
          !Object.hasOwn(LABEL_DEFAULTS,label.id) && !ITEM_CATEGORIES.includes(label.id))) return false;
    ids.add(label.id);
  }
  return true;
}
function itemLabelIds(fm) {
  const key=itemField(fm,"labels");
  if (Object.hasOwn(fm,key)) {
    const raw=fm[key];
    return [...new Set((Array.isArray(raw) ? raw : [raw]).filter(v=>typeof v==="string" && v.trim()))];
  }
  const old=fm[itemField(fm,"category")];
  const id=ITEM_CATEGORIES.find(k=>[k,...CATEGORY_LABELS[k]].some(name=>labelKey(name)===labelKey(String(old||""))));
  return id ? [id] : [];
}
function labelsFor(library,ids) {
  const labels=library.labels.filter(l=>ids.includes(l.id));
  // Preserve readable keys when a note is copied without the vault's label settings.
  for (const id of ids) if (!library.removed.includes(id) && !labels.some(l=>l.id===id))
    labels.push({id,name:id,icon:"tag",color:"#66758a"});
  return labels;
}
const itemGroupLabel = key => t(...ITEM_LABELS[key]);
const itemCategoryLabel = key => t(...CATEGORY_LABELS[key]);
const itemEnded = row => ["已完成","已取消","已归档"].includes(row.status);
const itemSection = row => itemEnded(row) ? "ended" : row.group;
const ITEM_FIELDS = {
  group:["分组","group","事项分组","itemgroup"],
  category:["分类","category","事项分类","itemcategory"],
  labels:["事项标签","itemlabels"],
  start:["开始日期","start","开始时间","开始","startdate","started","startedat"],
  due:["截止日期","due","截止时间","截止","duedate","deadline"],
  completed:["完成日期","completed","结束日期","完成时间","结束时间","completeddate","completedat","completiondate","finishedat","finished","enddate","完成","done"],
  cover:["封面","cover"],status:["状态","status"]
};
function itemDateKeys(fm) {
  return Object.keys(fm).filter(k=>{
    if (!ITEM_FIELDS.completed.includes(k.toLowerCase().replace(/[\s_-]/g,""))) return false;
    const raw=fm[k];
    if (typeof raw==="number" && raw<1e9) return false;
    return !!InsightIndex.parseDate(typeof raw==="number" && raw<1e11 ? raw*1000 : raw);
  });
}
function itemField(fm,field) {
  const aliases = ITEM_FIELDS[field];
  const keys = Object.keys(fm);
  const matching = aliases.map(alias=>keys.find(k=>k.toLowerCase().replace(/[\s_-]/g,"")===alias)).filter(Boolean);
  if (field==="completed") {
    const dates=itemDateKeys(fm);
    const dateKey=matching.find(k=>dates.includes(k));
    if (dateKey) return dateKey;
    const free=matching.find(k=>fm[k]==null || fm[k]==="");
    if (free) return free;
    const names=projectStatusKey(fm)==="状态" ? ["完成日期","完成时间"] : ["completed","completedDate","completionDate"];
    return names.find(k=>!Object.hasOwn(fm,k)) || names[0];
  }
  return matching[0] || aliases[projectStatusKey(fm)==="状态" ? 0 : 1];
}
function itemMetadata(fm,dateOf,created,text) {
  const value = field => text(fm[itemField(fm,field)]);
  const match = (field,keys,labels) => {
    const raw=value(field).toLowerCase();
    return keys.find(k=>k===raw || labels[k].some(s=>s.toLowerCase()===raw));
  };
  const group = match("group",STORED_ITEM_GROUPS,ITEM_LABELS) || "long";
  return {group,start:dateOf(ITEM_FIELDS.start) || created,due:dateOf(ITEM_FIELDS.due),cover:value("cover")};
}

function itemSpan(row,today,first,last) {
  // A backdated entry can precede a note imported from another vault.
  const start=first && (!row.start || first<row.start) ? first : row.start;
  const end=row.completed || (itemEnded(row) || row.start>today ? row.start : today);
  return {start,end:last && (!end || last>end) ? last : end};
}

function itemImage(app,source,raw) {
  if (!raw || hiddenPath(app,source)) return;
  const link = raw.trim().replace(/^!?\[\[|\]\]$/g,"").split("|")[0].trim();
  if (!/\.(png|gif|jpe?g|webp|avif|bmp)$/i.test(link) || /^(?:[a-z]+:|\/\/)/i.test(link)) return;
  const file = app.metadataCache.getFirstLinkpathDest?.(link,source) || app.vault.getAbstractFileByPath(link);
  return file instanceof TFile && !hiddenPath(app,file.path) && !jefInternal(file.path) ? file : null;
}

function itemThumbnails(parent,app,source,text) {
  const links = text.matchAll(/!\[\[([^\]\n]+)\]\]|!\[[^\]\n]*\]\(([^)\n]+)\)/g);
  let strip;
  for (const match of links) {
    let path=match[1] || match[2];
    if (match[2]) { try { path=decodeURIComponent(path); } catch { continue; } }
    const file=itemImage(app,source,path);
    if (!file) continue;
    strip ??= parent.createSpan({cls:"sj-item-pics"});
    strip.createEl("img",{attr:{loading:"lazy",src:app.vault.getResourcePath(file),alt:file.basename}});
    if (strip.childElementCount===4) break;
  }
}

const PROJECTS = "01 项目";
const QUESTIONS = NOTES + "/问题";
function contextKind(file, cache) {
  if (/^(模板|04 归档|附件|Templates|04 Archive|Attachments)\//.test(file.path)) return "";
  const type = String(cache?.frontmatter?.类型 || cache?.frontmatter?.type || "").trim();
  if (ITEM_TYPE.test(type)) return "项目";
  if (/^(问题|question)$/i.test(type)) return "问题";
  if (file.path.startsWith(PROJECTS + "/")) return "项目";
  if (file.path.startsWith(QUESTIONS + "/")) return "问题";
  return "";
}

function plainExcerpt(text) {
  return text.replace(/!?\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]/g,(_m,link,alias) => alias || link.split("/").pop())
    .replace(/\s+/g," ").trim();
}

function safeTitle(input) {
  const clean = input.replace(/[\x00-\x1f<>:"/\\|?*#\[\]\^]/g, " ").trim().replace(/\s+/g, " ").slice(0, 80).replace(/[. ]+$/, "");
  if (!clean) return t("未命名想法","Untitled idea");
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(clean) ? "_" + clean : clean;
}

function report(error) {
  new Notice(error?.message || String(error), 6000);
}

function button(parent, label, run, options = {}) {
  const b = parent.createEl("button", { cls: options.cls || "sj-link", attr: {type:"button","aria-label":label,title:label} });
  if (options.icon) setIcon(b.createSpan({cls:"sj-icon"}), options.icon);
  if (!options.iconOnly) b.createSpan({text:label});
  b.onclick = async ev => {
    ev.preventDefault();
    if (b.disabled) return;
    b.disabled = true;
    try { await run(ev); } catch (e) { report(e); }
    finally { b.disabled = false; }
  };
  return b;
}

class Journal extends Plugin {
  async onload() {
    this.language = useLanguage(this.app.loadLocalStorage(LANGUAGE_KEY));
    this.languageUpdates = [];
    this.contexts = new Map();
    this.contextReads = new WeakMap();
    this.panels = new Set();
    this.queue = Promise.resolve();
    this.live = true;
    if (Platform.isDesktopApp) this.privacy = this.addChild(new FolderPrivacy(this));
    this.system = new JournalSystem(this);
    this.addChild(this.system);
    if (Platform.isDesktopApp) {
      this.folderBrowser = this.addChild(new FolderBrowser(this));
      this.formatToolbar = this.addChild(new FormatToolbar(this));
      this.addSettingTab(new FormatSettings(this.formatToolbar));
    }
    localizedCommand(this,{id:"open-question",name:() => t("新建问题页","New question"),callback:() => new QuestionModal(this).open()});
    this.registerEvent(this.app.workspace.on("file-menu",(menu,file) => {
      const page = this.contexts.get(file.path);
      if (!page) return;
      const mode = page.kind === "项目" ? "记进展" : "补判断";
      menu.addItem(option => option.setTitle(page.group==="life" ? t("记一笔","Add entry") : actionLabel(mode)).setIcon("pencil").onClick(() => new ContinueModal(this,mode,page).open()));
    }));
    const vault = this.app.vault;
    this.registerEvent(vault.on("delete",file => this.forget(file.path)));
    this.registerEvent(vault.on("rename",(file,old) => {
      this.forget(old);
      if (file instanceof TFolder) {
        followDestinationRename(this.app,old,file.path);
        this.loadContexts();
      } else if (file instanceof TFile) this.readContext(file).catch(report);
    }));
    this.registerEvent(this.app.metadataCache.on("changed",(file,data) => this.readContext(file,data).catch(report)));
    this.app.workspace.onLayoutReady(() => {
      if (!this.live) return;
      // Earlier versions persisted these plugin panes in the workspace layout.
      for (const type of ["roadmap-journal-actions","roadmap-journal-capture"]) {
        for (const leaf of this.app.workspace.getLeavesOfType(type)) leaf.detach();
      }
      this.loadContexts();
    });
  }
  renderLanguage() {
    for (const update of this.languageUpdates) update();
    const {workspace} = this.app;
    const system = this.system;
    system.menu?.hide();
    for (const nav of system.navs.values()) nav.root.remove();
    system.navs.clear();
    if (Platform.isDesktopApp) system.mountNavigation();
    this.folderBrowser?.renderLanguage();
    for (const panel of this.formatToolbar?.panels || []) panel.buildButtons();
    this.privacy?.sync();
    for (const type of [CHECKIN_REPORT,HISTORY_VIEW,SPACE_VIEW]) {
      for (const leaf of workspace.getLeavesOfType(type)) {
        if (leaf.isDeferred) continue;
        const view = leaf.view;
        if (type === CHECKIN_REPORT) view.refresh();
        else view.renderLanguage?.();
        leaf.updateHeader?.();
      }
    }
  }
  onunload() {
    this.live = false;
    clearTimeout(this.timer);
  }
  changed() {
    if (!this.live) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      for (const panel of this.panels) panel.refresh();
    }, 70);
  }
  privacyChanged(path) {
    if (!this.live) return;
    const ws=this.app.workspace;
    this.folderBrowser?.privacyChanged();
    this.system?.refreshBackFiles();
    this.contextReads=new WeakMap();
    this.forget(path);
    clearTimeout(this.timer);
    for (const panel of this.panels) panel.refresh();
    for (const leaf of ws.getLeavesOfType(CHECKIN_REPORT)) {
      if (leaf.isDeferred || leaf.view?.section==='checkin') continue;
      leaf.view?.contentEl?.empty();
      leaf.view?.refresh?.();
    }
    this.loadContexts();
  }
  loadContexts() {
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!this.contexts.has(file.path)) this.readContext(file).catch(report);
    }
  }
  forget(path) {
    let removed = false;
    for (const key of this.contexts.keys()) {
      if (!path || insideFolder(key,path)) {
        this.contexts.delete(key);
        removed = true;
      }
    }
    if (removed) this.changed();
  }
  async readContext(file, data) {
    if (hiddenPath(this.app,file.path)) return;
    const path = file.path;
    const cache = this.app.metadataCache.getFileCache(file);
    const revision = (this.contextReads.get(file) || 0) + 1;
    this.contextReads.set(file,revision);
    const kind = contextKind(file,cache);
    if (!kind || file.extension !== "md") {
      if (this.contexts.delete(path)) this.changed();
      return;
    }
    const text = typeof data === "string" ? data : await this.app.vault.cachedRead(file);
    if (!this.live || file.path !== path || this.contextReads.get(file) !== revision || this.app.vault.getAbstractFileByPath(path) !== file) return;
    const latest = latestEntry(text,kind === "问题" ? "判断记录" : "进展与决定");
    const fm = cache?.frontmatter || {};
    this.contexts.set(path,{file,kind,text,latest,group:kind==="项目" ? this.system.index.metadata(file,"project")?.group : undefined,next:String(fm[nextField(fm)] || "")});
    this.changed();
  }
  serialize(action) {
    const result = this.queue.then(action);
    this.queue = result.catch(() => {});
    return result;
  }
  async dayFile(date) {
    const vault = this.app.vault;
    const directory = journalDirectory(vault,date);
    const path = directory + "/" + date + ".md";
    checkAccess(this.app,path);
    let file = vault.getAbstractFileByPath(path);
    if (file instanceof TFile) return file;
    if (!vault.getAbstractFileByPath(directory)) await vault.createFolder(directory);
    const templates = ["模板/日记模板.md","Templates/Journal template.md"];
    if (uiEnglish) templates.reverse();
    const template = templates.map(p => vault.getAbstractFileByPath(p)).find(f => f instanceof TFile);
    if (template) checkAccess(this.app,template.path);
    const content = template instanceof TFile ? (await vault.read(template)).replace(/\{\{(?:date|title)\}\}/g, date) : t("[[首页]]\n","[[Home]]\n");
    try { return await vault.create(path, content); }
    catch (e) {
      file = vault.getAbstractFileByPath(path);
      if (file instanceof TFile) return file;
      throw e;
    }
  }
}

class QuestionModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
  }
  onOpen() {
    this.setTitle(t("新建问题页","New question"));
    const form = this.contentEl.createEl("form",{cls:"sj-root sj-dialog"});
    const label = form.createEl("label",{text:t("问题","Question")});
    const name = label.createEl("input",{type:"text",attr:{placeholder:t("你想继续弄明白什么？","What would you like to explore?"),required:"",maxlength:"80"}});
    const folder = destinationFolder(form,this.app,"question",QUESTIONS);
    const save = form.createEl("button",{text:t("创建问题页","Create question"),cls:"sj-primary",attr:{type:"submit"}});
    form.onsubmit = async event => {
      event.preventDefault();
      if (save.disabled || !name.value.trim()) return;
      save.disabled = true;
      try {
        const path = folder.prefix()+safeTitle(name.value)+".md";
        checkAccess(this.app,path);
        if (this.app.vault.getAbstractFileByPath(path)) throw Error(t("已有同名问题，请换个标题。","A question with this name already exists."));
        const content = t("---\n类型: 问题\n创建: ","---\ntype: question\ncreated: ") + moment().format(dayFormat) +
          t("\n---\n\n## 判断记录\n\n## 引用与依据\n\n","\n---\n\n## Insights\n\n## References\n\n");
        const file = await this.app.vault.create(path,content);
        folder.remember(file);
        this.close();
        await this.app.workspace.getLeaf("tab").openFile(file);
      } catch(error) { report(error); save.disabled = false; }
    };
    name.focus();
  }
  onClose() { this.contentEl.empty(); }
}

class ContinueModal extends Modal {
  constructor(plugin, mode, subject, onSaved) {
    super(plugin.app);
    this.plugin = plugin;
    this.mode = mode;
    this.subject = subject;
    this.onSaved = onSaved;
  }
  onOpen() {
    const {mode,subject} = this;
    privacyByApp.get(this.app)?.popups?.add(this);
    const next = mode === "更新下一步";
    const life = subject.group==="life" && !next;
    const label = life ? t("记一笔","Add entry") : actionLabel(mode);
    this.setTitle(label);
    const form = this.contentEl.createEl("form",{cls:"sj-root sj-dialog"});
    form.createEl("p",{text:subject.file.basename});
    const date = mode==="记进展" ? form.createEl("label",{text:t("记录日期","Entry date")})
      .createEl("input",{attr:{type:"date",min:"1900-01-01",max:checkinToday(),value:subject.completed && subject.completed<checkinToday() ? subject.completed : checkinToday(),required:""}}) : null;
    const field = form.createEl("textarea",{attr:{rows:"4",required:"","aria-label":label,placeholder:life ? t("想记住什么？可以附上 ![[照片.jpg]]","What would you like to remember? Add ![[photo.jpg]] to include a photo.") : next ? t("下次回来时，从哪件具体的事开始？","What specific step will you start with next time?") : t("写下这次的新想法或进展…","Add an insight or a progress update…")}});
    if (next) {
      field.value = subject.next;
      field.required = false;
    }
    const save = form.createEl("button",{text:t("保存","Save"),cls:"sj-primary",attr:{type:"submit"}});
    form.onsubmit = async e => {
      e.preventDefault();
      const text = field.value.trim();
      if ((!next && !text) || save.disabled) return;
      save.disabled = true;
      try {
        checkAccess(this.app,subject.file.path);
        if (this.app.vault.getAbstractFileByPath(subject.file.path) !== subject.file)
          throw Error(t("文件已变化，请重新打开。","File changed. Please reopen it."));
        if (next) {
          await this.app.fileManager.processFrontMatter(subject.file, fm => {
            checkAccess(this.app,subject.file.path);
            const key = nextField(fm);
            if (String(fm[key] || "").trim() !== subject.next.trim() || (fm[key] != null && typeof fm[key] === "object"))
              throw Error(t("下一步已变化或使用了复杂属性，请在原文中检查。","Check the original note. The next step changed or uses a structured property."));
            fm[key] = text;
          });
        } else {
          const section = subject.kind === "问题" ? "判断记录" : "进展与决定";
          const day = date ? date.value : checkinToday();
          if (!validCheckinDate(day) || day>checkinToday()) throw Error(t("请选择今天或过去的日期。","Choose today or an earlier date."));
          const line = "- " + day + (day===checkinToday() ? " "+moment().format("HH:mm") : "") + " · " + text.replace(/\n/g,"\n  ");
          await this.app.vault.process(subject.file,source => {
            checkAccess(this.app,subject.file.path);
            return appendSection(source,section,line);
          });
        }
        new Notice(t("已保存","Saved"),1800);
        this.close();
        this.plugin.readContext?.(subject.file).catch(report);
        this.onSaved?.();
      } catch(err) { report(err); save.disabled = false; }
    };
    field.focus();
  }
  onClose() {
    privacyByApp.get(this.app)?.popups?.delete(this);
    this.contentEl.empty();
  }
}

const CHECKIN_REPORT = "roadmap-journal-report";
const HISTORY_VIEW = "roadmap-journal-history";
const REPORT_SECTION_KEY = "roadmap-journal:report-section";
const REPORT_SECTIONS = [
  ["project","事项","layers","Items","Item workspace"],
  ["note","笔记","notebook-text","Notes","Note report"],
  ["checkin","打卡","calendar-check","Check-ins","Check-in report"]
];
function reportSectionLabel(key) {
  const section = REPORT_SECTIONS.find(([id]) => id === key);
  return section ? t(section[1],section[3]) : "";
}
function reportMenuLabel(key) {
  const section = REPORT_SECTIONS.find(([id]) => id === key);
  return t(key==="project" ? "事项工作台" : section[1]+"报表",section[4]);
}
const CHECKIN_WEEK = [1,2,3,4,5,6,7];
const checkinToday = () => moment().format(dayFormat);
const checkinPlanEnd = today => moment(today,dayFormat).endOf("month").format(dayFormat);

function validCheckinDate(day) {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < "1900-01-01") return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === day;
}

function validCheckinCycle(cycle,start,from) {
  return cycle && Number.isSafeInteger(cycle.active) && cycle.active>0 &&
    Number.isSafeInteger(cycle.rest) && cycle.rest>0 && Number.isSafeInteger(cycle.active+cycle.rest) &&
    validCheckinDate(cycle.anchor) && cycle.anchor>=start && cycle.anchor<=from;
}

// Work in calendar dates, not local elapsed hours. Crossing a DST boundary
// or skipping a check-in never shifts the next scheduled rest day.
function cycleOffset(cycle,date) {
  return ((Date.parse(date)-Date.parse(cycle.anchor))/86400000) % (cycle.active+cycle.rest);
}

function checkinPeriod(goal,date) {
  for (let i=goal.periods.length-1; i>=0; i--) {
    if (goal.periods[i].from<=date) return goal.periods[i];
  }
  return null;
}

const backImagePattern = /\.(?:png|jpe?g|webp|gif)$/i;
function renamedBackPath(path,from,to,pattern) {
  if (!insideFolder(path,from)) return path;
  const next = to + path.slice(from.length);
  return pattern.test(next) ? next : path;
}
function renameBackLinks(entry,from,to) {
  entry.images = entry.images.map(path => renamedBackPath(path,from,to,backImagePattern));
  entry.notes = entry.notes.map(path => renamedBackPath(path,from,to,/\.md$/i));
}
function validBackEntry(entry) {
  const paths = (values,ext) => Array.isArray(values) && values.every(path => typeof path === "string" &&
    !/^(?:\/|[a-z]+:)|(?:^|\/)\.\.?(?:\/|$)|[\x00-\x1f\\]/i.test(path) && ext.test(path));
  return entry && typeof entry.text === "string" && paths(entry.images,backImagePattern) && paths(entry.notes,/\.md$/i);
}

function validateCheckins(goals) {
  const ids = new Set();
  const weekdays = days => Array.isArray(days) && days.every(n => CHECKIN_WEEK.includes(n));
  if (!Array.isArray(goals)) throw Error(t("打卡数据格式有误","Invalid check-in data."));
  for (const g of goals) {
    if (!g || typeof g.id !== "string" || !g.id || ids.has(g.id) || !validCheckinDate(g.start) ||
        typeof g.name !== "string" || !g.name.trim() || /[\r\n]/.test(g.name) ||
        typeof g.archived !== "boolean" || !weekdays(g.weekdays) || !g.weekdays.length ||
        (g.backs !== undefined && (!g.backs || typeof g.backs!=="object" || Array.isArray(g.backs) ||
          !Object.entries(g.backs).every(([d,entry]) => validCheckinDate(d) && validBackEntry(entry)))) ||
        (g.dayOverrides !== undefined && (!g.dayOverrides || typeof g.dayOverrides !== "object" ||
          Array.isArray(g.dayOverrides) || !Object.entries(g.dayOverrides).every(([d,v]) => validCheckinDate(d) && typeof v === "boolean"))) ||
        !Array.isArray(g.checks) || !g.checks.every(d => validCheckinDate(d) && g.dayOverrides?.[d] !== false &&
          (d >= g.start || g.dayOverrides?.[d] === true)) ||
        !Array.isArray(g.periods) || g.periods[0]?.from !== g.start ||
        (g.cycle!=null && !validCheckinCycle(g.cycle,g.start,g.periods.at(-1)?.from)) ||
        !g.periods.every((p,i) => p && validCheckinDate(p.from) && weekdays(p.days) &&
          (p.cycle==null || validCheckinCycle(p.cycle,g.start,p.from)) &&
          (!i || p.from > g.periods[i-1].from))) throw Error(t("打卡目标或记录格式有误","Invalid goal or check-in record."));
    ids.add(g.id);
  }
}

// Each schedule change starts a new period. Never recalculate past expectations
// from the current schedule. A completed day survives an edit or archive that day.
function checkinDue(goal,date,weekday,checked) {
  const period = checkinPeriod(goal,date);
  // Archive periods pause even manually added days but retain completed history.
  if (period && !period.cycle && !period.days.length) return checked ?? goal.checks.includes(date);
  // One-off changes never shift the weekly schedule or the cycle anchor.
  const override = goal.dayOverrides?.[date];
  if (override !== undefined) return override;
  if (!period) return false;
  const scheduled = period.cycle
    ? cycleOffset(period.cycle,date)<period.cycle.active
    : period.days.includes(weekday || new Date(date).getUTCDay() || 7);
  return scheduled || (checked ?? goal.checks.includes(date));
}

function setCheckinDay(goal,date,due) {
  // Discard redundant overrides, including when dragging a sticker back home.
  delete goal.dayOverrides?.[date];
  if (checkinDue(goal,date,undefined,false) !== due) (goal.dayOverrides ??= {})[date] = due;
  if (goal.dayOverrides && !Object.keys(goal.dayOverrides).length) delete goal.dayOverrides;
  delete goal.magnetSpots?.[date];
  if (goal.magnetSpots && !Object.keys(goal.magnetSpots).length) delete goal.magnetSpots;
}

function checkinMoveError(goal,from,to,today) {
  if (!validCheckinDate(to) || to > checkinPlanEnd(today)) return t("请选择本月底或之前的日期。","Choose a date no later than the end of this month.");
  if (from === to) return t("请选择另一天。","Choose a different date.");
  if (goal.checks.includes(to)) return t("这一天已经打过卡了。","You’ve already checked in for this day.");
  if (goal.backs?.[from] && goal.backs?.[to])
    return t("两天的贴纸背面都有记录，请先整理后再移动。","Both stickers have entries. Combine or clear one before moving.");
  const done = goal.checks.includes(from);
  if (done && to > today) return t("已完成的打卡只能移到今天或过去的日期。","You can only move a completed check-in to today or an earlier date.");
  if (checkinDue(goal,to) && !done) return t("这一天已有同一目标的计划，不能重复安排。","This goal is already scheduled for that day.");
  const period = checkinPeriod(goal,to);
  if (period && !period.cycle && !period.days.length) return t("目标在这一天已归档，请选择其他日期。","This goal was archived on that day. Choose a different date.");
  return "";
}

function editCheckinDay(goal,from,to) {
  if (!validCheckinDate(from) || !checkinDue(goal,from)) throw Error(t("这一天已没有该目标的计划。","This goal is no longer scheduled for that day."));
  if (to !== undefined) {
    const error = checkinMoveError(goal,from,to,checkinToday());
    if (error) throw Error(error);
  }
  const done = goal.checks.includes(from);
  goal.checks = goal.checks.filter(d => d !== from);
  // Dropping a completion on another scheduled day transfers just the check.
  // Keep both planned stickers so the original day can still be checked off.
  const transfer = to !== undefined && checkinDue(goal,to);
  const entry = goal.backs?.[from];
  if (entry) {
    delete goal.backs[from];
    if (to !== undefined) goal.backs[to] = entry;
    if (!Object.keys(goal.backs).length) delete goal.backs;
  }
  if (!transfer) {
    setCheckinDay(goal,from,false);
    if (to !== undefined) setCheckinDay(goal,to,true);
  }
  if (done && to !== undefined) {
    goal.checks.push(to);
    goal.checks.sort();
  }
  return transfer;
}

function checkinStats(goals,start,end) {
  const result = {done:0,planned:0,fullDays:0,best:0,current:0,days:[]};
  const today = checkinToday();
  if (!validCheckinDate(start) || !validCheckinDate(end) || start > end || start > today) return result;
  const stop = Date.parse(end > today ? today : end);
  const indexes = goals.map(g => new Set(g.checks));
  // UTC date arithmetic over local ISO dates keeps the loop independent of DST.
  for (let ms=Date.parse(start); ms<=stop; ms+=86400000) {
    const d = new Date(ms);
    const date = d.toISOString().slice(0,10);
    const weekday = d.getUTCDay() || 7;
    let done = 0, planned = 0;
    for (let i=0; i<goals.length; i++) {
      const checked = indexes[i].has(date);
      if (!checkinDue(goals[i],date,weekday,checked)) continue;
      planned++;
      if (checked) done++;
    }
    result.days.push({date,done,planned});
    if (!planned) continue;
    result.done += done;
    result.planned += planned;
    if (done === planned) result.fullDays++;
    if (done) {
      result.best = Math.max(result.best,++result.current);
    } else if (date < today) result.current = 0;
  }
  return result;
}

function checkinSummary(source,date,goals) {
  const planned = goals.filter(g => checkinDue(g,date));
  const names = planned.filter(g => g.checks.includes(date)).map(g => g.name.replace(/[\\[\]*_~<>\x60#|]/g,"\\$&"));
  const marker = " ^sj-checkin-" + date;
  const line = t("- 打卡 ","- Check-ins ") + names.length + " / " + planned.length + (names.length ? " · " + names.join(t("、",", ")) : "") + marker;
  const previous = source.split(/\r?\n/).find(s => /^- (?:打卡|Check-ins) /.test(s) && s.endsWith(marker));
  if (previous) return source.replace(previous,() => line);
  return appendSection(source,t("打卡记录","Check-ins"),line);
}

function setSchedule(goal,from,days,cycle) {
  goal.periods = goal.periods.filter(p => p.from < from);
  const last = goal.periods.at(-1);
  if (cycle) {
    if (last?.cycle?.anchor===cycle.anchor && last.cycle.active===cycle.active && last.cycle.rest===cycle.rest) return;
    goal.periods.push({from,days:[],cycle:{...cycle}});
  } else if (!last || last.cycle || last.days.join()!==days.join()) {
    goal.periods.push({from,days:[...days]});
  }
}

// Read-only vault reports. Only counts are cached, never the note bodies.
class InsightIndex {
  constructor(app) { this.app = app; this.reset(); }
  reset() { this.counts = new WeakMap(); }
  invalidate(file) { this.counts.delete(file); }

  static attachmentFolder(vault) {
    const configured = vault.getConfig?.("attachmentFolderPath");
    // "/" and "./" store attachments beside notes, not in a dedicated folder.
    return typeof configured === "string" ? configured.replace(/^\/+|\/+$/g,"") : "";
  }
  static isAttachment(path,attachments) {
    if (path.startsWith("附件/")) return true;
    if (!attachments || attachments === ".") return false;
    return attachments.startsWith("./") ? ("/"+path).includes(attachments.slice(1)+"/") : path.startsWith(attachments+"/");
  }

  date(value) { return InsightIndex.parseDate(value); }
  static parseDate(value) {
    if (typeof value === "number" || value instanceof Date) {
      const d = new Date(value);
      const local = [d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
      return validCheckinDate(local) ? local : "";
    }
    const parts = String(value ?? "").trim().match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?=$|[T\s])/);
    if (!parts) return "";
    const day = parts[1]+"-"+parts[2].padStart(2,"0")+"-"+parts[3].padStart(2,"0");
    return validCheckinDate(day) ? day : "";
  }

  status(raw,fallback) {
    const key = raw.toLowerCase().replace(/[\s_-]+/g,"");
    if (/^(进行中|进行|执行中|在做|doing|inprogress|active|ongoing|started)$/.test(key)) return "进行中";
    if (/^(待开始|未开始|待办|计划中|todo|backlog|planned|pending|notstarted)$/.test(key)) return "待开始";
    if (/^(完成|已完成|已完结|done|complete|completed|finished)$/.test(key)) return "已完成";
    if (/^(等待|等待中|阻塞|blocked|waiting)$/.test(key)) return "等待中";
    if (/^(暂停|已暂停|搁置|已搁置|挂起|hold|onhold|paused)$/.test(key)) return "暂停";
    if (/^(已取消|取消|放弃|已放弃|canceled|cancelled|abandoned)$/.test(key)) return "已取消";
    if (/^(归档|已归档|archive|archived)$/.test(key)) return "已归档";
    return raw || fallback;
  }

  metadata(file,kind,attachments=InsightIndex.attachmentFolder(this.app.vault)) {
    const {path,basename} = file;
    // Recompute both folder keys from the current path on each refresh. Only
    // body counts can be reused when a note or one of its parents moves.
    const directory = path.substring(0,path.lastIndexOf("/"));
    const folder = directory.split("/",1)[0];
    if (InsightIndex.isAttachment(path,attachments)) return;
    if (kind === "project" && (path === "首页.md" || path === "Home.md" || folder === "模板" || folder === "Templates")) return;
    const cache = this.app.metadataCache.getFileCache(file);
    const fm = Object.create(null);
    for (const [key,value] of Object.entries(cache?.frontmatter || {}))
      fm[key.toLowerCase().replace(/[\s_-]+/g,"")] = Array.isArray(value) ? value[0] : value;
    const text = value => typeof value === "string" ? value.trim() : "";
    const type = text(fm.类型) || text(fm.type);
    const archive = /^(?:00 归档|04 归档|04 Archive)\//.test(path);
    const project = (path.startsWith(PROJECTS+"/") && !/^(问题|question)$/i.test(type)) || ITEM_TYPE.test(type) ||
      (archive && (/^04 归档\/(01 项目|项目|projects?)\//i.test(path) || "下一步" in fm || "next" in fm || "nextaction" in fm ||
        cache?.headings?.some(h => /^(怎样算完成|definition of done)$/i.test(h.heading))));
    if (kind === "project" && !project) return;
    const journal = path.startsWith(JOURNALS+"/") || path.startsWith("Journal/");
    const dateOf = keys => {
      for (const key of keys) {
        const raw = fm[key];
        // A numeric completion flag or progress percentage isn't a timestamp.
        if (typeof raw === "number" && raw < 1e9) continue;
        const date = this.date(typeof raw === "number" && raw < 1e11 ? raw*1000 : raw);
        if (date) return date;
      }
      return "";
    };
    const created = dateOf(["创建","创建日期","创建时间","created","createdat","createddate","日期","date"]) ||
      (journal && this.date(basename)) || this.date(file.stat.ctime);
    const completed = project ? dateOf(ITEM_FIELDS.completed) : dateOf(["完成日期","完成时间","完成","completed","completedat","completeddate","completiondate","finished","finishedat","done"]);
    const done = completed || fm.完成 === true || fm.completed === true || fm.done === true;
    return {file,path,title:basename,created,completed,folder,directory,
      ...(project ? {...itemMetadata(fm,dateOf,created,text),labelIds:itemLabelIds(cache?.frontmatter || {})} : {}),
      status:this.status(text(fm.状态)||text(fm.status),done ? "已完成" : archive ? "已归档" : project ? "进行中" : ""),
      type:ITEM_TYPE.test(type) ? t("事项","Item") :
        /^(问题|question)$/i.test(type) ? t("问题","Question") :
        /^(笔记|note)$/i.test(type) ? t("笔记","Note") : type || folder,
      next:text(fm.下一步)||text(fm.next)||text(fm.nextaction)};
  }

  wordCount(source) {
    let han = 0;
    const body = source
      .replace(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/,"")
      .replace(/<!--[\s\S]*?-->|%%[\s\S]*?%%|<[^>\n]+>/g," ")
      .replace(/!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^\n)]*\)/g," ")
      .replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g,(_,path,label) => label || path.split("/").pop())
      .replace(/\[([^\]\n]*)\]\([^\n)]*\)/g,"$1")
      .replace(/https?:\/\/[^\s<>\u3000-\u9fff]+|^\s*(?:[-+*]\s+\[[ xX]\]|\d+[.)](?=\s))|(?:^|\s)\^[a-zA-Z0-9-]+[ \t]*$/gm," ")
      .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu,() => { han++; return " "; });
    return han + (body.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length || 0);
  }

  words(file) {
    const counts = this.counts;
    const stamp = file.stat.mtime + ":" + file.stat.size;
    const previous = counts.get(file);
    if (previous?.stamp === stamp) return previous.promise;
    const promise = this.app.vault.cachedRead(file).then(raw => this.wordCount(raw));
    counts.set(file,{stamp,promise});
    promise.catch(() => { if (counts.get(file)?.promise === promise) counts.delete(file); });
    return promise;
  }

  async rows(kind) {
    const rows = [];
    let skipped = 0;
    const attachments = InsightIndex.attachmentFolder(this.app.vault);
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (hiddenPath(this.app,file.path)) continue;
      const row = this.metadata(file,kind,attachments);
      if (!row) continue;
      if (kind !== "project" && !row.created) { skipped++; continue; }
      rows.push(row);
    }
    if (kind === "project") {
      rows.skipped = skipped;
      return rows;
    }
    // Bound simultaneous reads even on a first run with a large vault.
    let cursor = 0;
    const worker = async () => {
      while (cursor < rows.length) {
        const row = rows[cursor++];
        try { row.words = await this.words(row.file); }
        catch { skipped++; }
      }
    };
    await Promise.all(Array.from({length:Math.min(8,rows.length)},worker));
    const result = rows.filter(r => r.words !== undefined);
    result.skipped = skipped;
    return result;
  }
}

// Only write into an existing, visible destination. The three creation dialogs
// remember their choices independently and never recreate a renamed directory.
const destinationKey = kind => "roadmap-journal:folder:"+kind;
function followDestinationRename(app,from,to) {
  if (!from || !to || from === to) return;
  for (const kind of ["note","project","question"]) {
    const key = destinationKey(kind);
    const saved = app.loadLocalStorage(key);
    if (typeof saved === "string" && (saved === from || saved.startsWith(from+"/")))
      app.saveLocalStorage(key,to+saved.slice(from.length));
  }
}
function destinationFolder(form,app,kind,legacy) {
  const {vault} = app;
  const key = destinationKey(kind);
  const label = form.createEl("label",{cls:"sj-destination",text:t("保存到","Save to")});
  const select = label.createEl("select",{attr:{"aria-label":t("保存到文件夹","Destination folder")}});
  const attachments = InsightIndex.attachmentFolder(vault);
  const folders = new Map([["",null]]);
  select.createEl("option",{text:t("根目录","Vault root"),attr:{value:""}});
  const available = vault.getAllFolders(false).filter(f => f.path && f.path!=="/" && !hiddenPath(app,f.path) &&
    !InsightIndex.isAttachment(f.path+"/",attachments));
  for (const folder of available.sort((a,b)=>a.path.localeCompare(b.path,t("zh-CN","en"),{numeric:true}))) {
    folders.set(folder.path,folder);
    select.createEl("option",{text:folder.path,attr:{value:folder.path}});
  }
  let preferred = app.loadLocalStorage(key);
  if (!folders.has(preferred)) preferred = legacy;
  if (!folders.has(preferred) && kind !== "note") {
    // An explicitly typed page is a stronger hint than a folder number or name.
    const expected = kind === "project" ? ITEM_TYPE : /^(问题|question)$/i;
    let newest = -1;
    for (const file of vault.getMarkdownFiles()) {
      const parent = file.parent?.path;
      if (!folders.has(parent) || file.stat.mtime <= newest || /^(模板|04 归档)(\/|$)/.test(parent)) continue;
      const fm = app.metadataCache.getFileCache(file)?.frontmatter;
      if (!expected.test(String(fm?.类型 || fm?.type || "").trim())) continue;
      preferred = parent;
      newest = file.stat.mtime;
    }
  }
  if (!folders.has(preferred) && vault.getConfig?.("newFileLocation")==="folder")
    preferred = vault.getConfig("newFileFolderPath");
  select.value = folders.has(preferred) ? preferred : "";
  return {
    label,
    prefix() {
      const path = select.value;
      checkAccess(app,path);
      if (path && (vault.getAbstractFileByPath(path)!==folders.get(path) ||
          InsightIndex.isAttachment(path+"/",InsightIndex.attachmentFolder(vault))))
        throw Error(t("保存位置已变化，请重新选择文件夹。","The destination changed. Choose a folder again."));
      return path ? path+"/" : "";
    },
    remember(file) { app.saveLocalStorage(key,file.path.substring(0,file.path.lastIndexOf("/"))); }
  };
}

// Only follow direct relationships. The link index supplies canonical vault paths,
// while cached references retain source lines and explicit heading/block targets.
async function projectMaterials(app,projectFile) {
  const {vault,metadataCache:cache} = app;
  const result = {notes:[],questions:[],attachments:[],tasks:[]};
  const visible = file => file?.path && file.extension && !/(?:^|\/)(?:模板|Templates)\/|\.jotelm$/i.test(file.path) &&
    !hiddenPath(app,file.path) && !jefInternal(file.path) && vault.getAbstractFileByPath(file.path) === file;
  if (!visible(projectFile)) return result;
  const root = projectFile.path;
  const markdown = file => /\.md$/i.test(file.path);
  const lineOf = ref => ref?.position?.start?.line;
  const targetLine = (meta,sub) => {
    if (!sub) return;
    if (sub.startsWith("^")) return lineOf(meta?.blocks?.[sub.slice(1)]);
    const heading = sub.split("#").pop().trim().toLowerCase();
    return lineOf(meta?.headings?.find(h => h.heading.toLowerCase() === heading));
  };
  const outgoing = file => {
    const targets = new Map();
    const meta = cache.getFileCache(file);
    for (const path of Object.keys(cache.resolvedLinks?.[file.path] || {})) {
      const target = vault.getAbstractFileByPath(path);
      if (target !== file && visible(target)) targets.set(path,{file:target});
    }
    for (const ref of [...(meta?.links || []),...(meta?.embeds || []),...(meta?.frontmatterLinks || [])]) {
      if (typeof ref.link !== "string") continue;
      const link = ref.link.split("|",1)[0];
      const path = link.split("#",1)[0];
      if (!path || /^[a-z]+:/i.test(path)) continue;
      const target = cache.getFirstLinkpathDest?.(path,file.path);
      if (target === file || !visible(target)) continue;
      const edge = targets.get(target.path) || {file:target};
      edge.line ??= lineOf(ref);
      if (link.length > path.length && !edge.sub) edge.sub = link.slice(path.length+1);
      targets.set(target.path,edge);
    }
    return targets;
  };
  const direct = outgoing(projectFile);
  const notes = [{file:projectFile,path:root,links:direct}];
  for (const file of vault.getMarkdownFiles()) {
    const path = file.path;
    const known = cache.resolvedLinks?.[path];
    if (path === root || (!direct.has(path) && known && !known[root]) || !visible(file)) continue;
    const links = outgoing(file);
    const incoming = links.get(root);
    if (!incoming && !direct.has(path)) continue;
    const meta = cache.getFileCache(file);
    const line = targetLine(meta,direct.get(path)?.sub) ?? incoming?.line;
    notes.push({file,path,line,incoming:!!incoming,links});
  }

  // Read bodies only for indexed, unchecked tasks. Recheck the Markdown because
  // the cache can lag a recent edit. A single unreadable note need not block others.
  let cursor = 0;
  const worker = async () => {
    while (cursor < notes.length) {
      const row = notes[cursor++];
      const {file,path} = row;
      if (path !== file.path || !visible(file)) continue;
      const items = cache.getFileCache(file)?.listItems || [];
      const pending = items.filter(i => i.task === " " || i.task === "").map(lineOf);
      if (!pending.length) continue;
      let lines;
      try { lines = (await vault.cachedRead(file)).split(/\r?\n/); }
      catch { continue; }
      row.tasks = [];
      for (const line of new Set(pending)) {
        const match = lines[line]?.match(/^[\s>]*(?:[-+*]|\d+[.)])\s+\[ \]\s+(.+)$/);
        if (!match) continue;
        const text = match[1].replace(/\s+\^[a-zA-Z0-9-]+\s*$/,"").trim();
        if (text) row.tasks.push({file,line,text});
      }
    }
  };
  await Promise.all(Array.from({length:Math.min(4,notes.length)},worker));
  if (projectFile.path !== root || !visible(projectFile)) return result;
  const attachments = new Map();
  for (const {file,path,incoming,line,links,tasks} of notes) {
    if (file.path !== path || !visible(file)) continue;
    if (file !== projectFile) {
      const group = contextKind(file,cache.getFileCache(file)) === "问题" ? result.questions : result.notes;
      group.push({file,line,incoming});
    }
    if (tasks) result.tasks.push(...tasks);
    if (file === projectFile || incoming) {
      for (const [key,edge] of links) {
        if (edge.file.path === key && !markdown(edge.file) && visible(edge.file))
          attachments.set(key,{file:edge.file,line:undefined,incoming:false});
      }
    }
  }
  result.attachments = [...attachments.values()];
  const newest = (a,b) => b.file.stat.mtime-a.file.stat.mtime || a.file.path.localeCompare(b.file.path);
  for (const group of [result.notes,result.questions,result.attachments]) group.sort(newest);
  result.tasks.sort((a,b) => (b.file===projectFile)-(a.file===projectFile) || newest(a,b) || a.line-b.line);
  return result;
}

// Per-device positions for notes opened from the project workspace only.
const PROJECT_POSITIONS = "roadmap-journal:project-positions";
class ProjectPositions {
  constructor(app) {
    this.app = app;
    const data = app.loadLocalStorage(PROJECT_POSITIONS);
    this.last = typeof data?.last === "string" ? data.last : "";
    this.places = new Map();
    if (Array.isArray(data?.places)) for (const item of data.places) {
      if (typeof item?.project === "string" && typeof item.path === "string" &&
          Number.isInteger(item.line) && item.line>=0) this.places.set(item.project,item);
    }
  }
  save() {
    this.app.saveLocalStorage(PROJECT_POSITIONS,{last:this.last,places:[...this.places.values()]});
  }
  select(path) {
    if (this.last === path) return;
    this.last = path;
    this.save();
  }
  resolve(row,materials) {
    const saved = this.places.get(row.path);
    if (!saved || hiddenPath(this.app,saved.path)) return null;
    const file = this.app.vault.getAbstractFileByPath(saved.path);
    if (!file || file.extension!=="md" || file!==row.file &&
        ![...materials.notes,...materials.questions].some(m => m.file===file)) return null;
    return {file,line:saved.line};
  }
  move(from,to) {
    if (!from) return;
    const update = path => !insideFolder(path,from) ? path : to ? to+path.slice(from.length) : "";
    let changed = false;
    if (insideFolder(this.last,from)) {
      this.last = update(this.last);
      changed = true;
    }
    for (const [project,place] of [...this.places]) {
      const key = update(project), path = update(place.path);
      if (key===project && path===place.path) continue;
      this.places.delete(project);
      if (key && path) this.places.set(key,{project:key,path,line:place.line});
      changed = true;
    }
    if (changed) this.save();
  }
  rememberCursor() {
    const active = this.active;
    this.active = null;
    if (!active) return;
    const {leaf,file,project} = active;
    if (leaf.view?.file!==file || leaf.view.getMode?.()==="preview" ||
        hiddenPath(this.app,file.path) || hiddenPath(this.app,project.path)) return;
    const current = this.places.get(project.path);
    const line = leaf.view.editor?.getCursor?.()?.line;
    if (current?.path===file.path && Number.isInteger(line) && line>=0 && current.line!==line) {
      current.line = line;
      this.save();
    }
  }
  follow(leaf) {
    if (this.active?.leaf===leaf) return;
    this.rememberCursor();
    if (leaf?.view?.getViewType?.()===CHECKIN_REPORT && leaf.view.section==="project")
      leaf.view.panels?.get("project")?.updateResume?.();
  }
  async open(project,file,line) {
    const {workspace,vault} = this.app;
    for (const f of [project,file]) {
      checkAccess(this.app,f.path);
      if (vault.getAbstractFileByPath(f.path)!==f || jefInternal(f.path) || /\.jotelm$/i.test(f.path))
        throw Error(t("文件已变化，请刷新后重试。","This file changed. Refresh and try again."));
    }
    this.rememberCursor();
    const md = file.extension==="md";
    const target = md && Number.isInteger(line) && line>=0;
    const existing = md && workspace.getLeavesOfType("markdown").find(l => !l.isDeferred && l.view?.file===file &&
      (!l.getRoot || l.getRoot()===workspace.rootSplit));
    const leaf = existing || workspace.getLeaf("tab");
    if (existing) {
      await workspace.revealLeaf(leaf);
      workspace.setActiveLeaf(leaf,{focus:true});
      if (target) leaf.setEphemeralState?.({line});
    } else await leaf.openFile(file,target ? {active:true,eState:{line}} : {active:true});
    if (!md || hiddenPath(this.app,file.path) || hiddenPath(this.app,project.path)) return;
    const editor = leaf.view?.file===file && leaf.view.getMode?.()!=="preview" ? leaf.view.editor : null;
    if (editor && target) {
      line = Math.min(line,editor.lastLine?.() ?? line);
      const pos = {line,ch:0};
      editor.setCursor?.(pos);
      editor.scrollIntoView?.({from:pos,to:pos},true);
    }
    this.active = {project,file,leaf};
    this.last = project.path;
    this.places.set(project.path,{project:project.path,path:file.path,line:target ? line : editor?.getCursor?.()?.line ?? 0});
    this.save();
  }
}

class JournalSystem extends Component {
  constructor(plugin) {
    super();
    this.plugin = plugin;
    this.app = plugin.app;
    this.name = plugin.manifest?.name || "JotElm";
    this.goals = [];
    this.itemLabels = defaultItemLabels();
    this.opening = new Map();
    this.navs = new Map();
    this.managers = new Set();
    this.stickerClicks = new Map();
    this.index = new InsightIndex(this.app);
    this.positions = new ProjectPositions(this.app);
    this.today = checkinToday();
    this.selectedDate = "";
  }
  get reportTitle() { return this.name+t(" 报表"," reports"); }

  onload() {
    this.live = true;
    const {plugin,app} = this;
    const workspace = app.workspace;
    this.ready = this.loadGoals();
    this.pending = this.ready;
    plugin.registerView(CHECKIN_REPORT,leaf => new CheckinReportView(leaf,this));
    plugin.registerView(HISTORY_VIEW,leaf => new JournalHistory(leaf,this));
    const command = (id,name,fn) => localizedCommand(plugin,{id,name,callback:() => Promise.resolve().then(fn).catch(report)});
    command("home",() => t("打开 ","Open ")+this.reportTitle,() => this.report());
    for (const [key] of REPORT_SECTIONS)
      command("report-"+key,() => t("查看","View ")+reportMenuLabel(key).toLowerCase(),() => this.report(key));
    command("quick-entry",() => t("记一笔","Add a quick note"),() => new QuickEntry(this,checkinToday()).open());
    command("checkin",() => t("今日打卡","Check in today"),() => this.openDay(checkinToday()));
    command("checkin-goals",() => t("管理打卡目标","Manage goals"),() => this.manage());
    command("history",() => t("问题与事项","Questions and items"),() => this.history());
    localizedRibbon(plugin,"chart-column",() => this.reportTitle,() => this.report().catch(report));
    const invalidate = file => {
      // Attachment links can also change the currently displayed project's materials.
      if (file) this.index.invalidate(file);
      clearTimeout(this.reportTimer);
      this.reportTimer = setTimeout(() => {
        if (!this.live) return;
        for (const leaf of workspace.getLeavesOfType(CHECKIN_REPORT)) {
          if (!leaf.isDeferred && leaf.view?.section !== "checkin") leaf.view?.refresh?.();
        }
      },350);
    };
    for (const event of ["create","rename","modify","delete"]) this.registerEvent(app.vault.on(event,invalidate));
    this.registerEvent(app.vault.on("rename",(file,oldPath) => {
      this.positions.move(oldPath,file.path);
      this.followBackRename(oldPath,file.path).catch(report);
    }));
    this.registerEvent(app.vault.on("delete",file => {
      this.positions.move(file.path);
      this.refreshBackFiles();
    }));
    this.registerEvent(app.metadataCache.on("changed",invalidate));
    this.registerEvent(app.metadataCache.on("resolved",() => invalidate()));
    this.registerEvent(workspace.on("active-leaf-change",leaf => this.positions.follow(leaf)));
    if (Platform.isDesktopApp) {
      const mount = () => {
        if (this.navFrame) return;
        this.navFrame = window.requestAnimationFrame(() => {
          this.navFrame = 0;
          if (this.live) this.mountNavigation();
        });
      };
      workspace.onLayoutReady(() => { if (this.live) mount(); });
      this.registerEvent(workspace.on("layout-change",mount));
      this.registerEvent(workspace.on("active-leaf-change",mount));
    }
    this.registerInterval(window.setInterval(() => {
      const today = checkinToday();
      if (this.today !== today) {
        if (this.selectedDate === today) this.selectedDate = "";
        this.today = today;
        this.refresh();
      }
    },30000));
  }

  onunload() {
    this.live = false;
    this.positions.rememberCursor();
    clearTimeout(this.reportTimer);
    if (this.navFrame) window.cancelAnimationFrame(this.navFrame);
    for (const nav of this.navs.values()) nav.root.remove();
    this.navs.clear();
    for (const modal of this.managers) modal.close();
    for (const timer of this.stickerClicks.values()) clearTimeout(timer);
    this.stickerClicks.clear();
    this.backModal?.close();
    this.finishModal?.close();
    this.dayModal?.close();
    this.menu?.hide();
  }

  async loadGoals() {
    try {
      const data = await this.plugin.loadData();
      if (data != null && (typeof data !== "object" || Array.isArray(data))) throw Error(t("无法识别插件数据","Unrecognized plugin data."));
      if (data?.checkins != null && data.checkins.version !== 1) throw Error(t("无法识别打卡数据版本","Unsupported check-in data version."));
      const savedGoals = data?.checkins == null ? [] : data.checkins.goals;
      validateCheckins(savedGoals);
      // Sticker defaults are derived in memory. Label-only saves keep the original records.
      const goals = savedGoals.map(goal=>({...goal}));
      assignMagnets(goals);
      // Derive existing collections in memory. Opening Review never writes the vault.
      for (const goal of goals) rememberFinishes(goal);
      this.data = data || {};
      this.itemLabels=validLabelLibrary(data?.itemLabels) ? data.itemLabels : defaultItemLabels();
      this.goals = goals;
    } catch (err) {
      this.loadError = Error(t("打卡数据读取失败，已暂停写入以保留原文件。","Couldn’t read check-in data. Saving is paused to protect the original file. ") + err.message);
      report(this.loadError);
    }
    if (this.live) this.refresh();
  }

  // Both collections share data.json. Serialize their writes and publish only on success.
  queueSave(action) {
    const task = (this.pending || Promise.resolve()).then(async () => {
      if (this.loadError) throw this.loadError;
      if (!this.live) throw Error(t("请重新打开","Please reopen ")+this.name);
      await action();
    });
    this.pending = task.catch(() => {});
    return task;
  }
  saveLabels(previous,next) {
    return this.queueSave(async()=>{
      if (this.itemLabels!==previous) throw Error(t("标签已变化，请重新打开。","Labels changed. Reopen this dialog."));
      if (!validLabelLibrary(next) || (this.data?.itemLabels!=null && !validLabelLibrary(this.data.itemLabels)))
        throw Error(t("无法识别标签配置，已停止保存。","Unrecognized label settings. Saving is paused."));
      const data={...this.data,itemLabels:next};
      await this.plugin.saveData(data);
      this.data=data;
      this.itemLabels=next;
      if (this.live) for (const leaf of this.app.workspace.getLeavesOfType(CHECKIN_REPORT)) {
        if (!leaf.isDeferred && leaf.view?.section==="project") leaf.view.refresh();
      }
    });
  }
  change(mutator) {
    return this.queueSave(async()=>{
      const goals = JSON.parse(JSON.stringify(this.goals));
      if (mutator(goals) === false) return;
      validateCheckins(goals);
      const data = {...this.data,checkins:{...this.data.checkins,version:1,goals}};
      await this.plugin.saveData(data);
      this.data = data;
      this.goals = goals;
      if (this.live) this.refresh();
    });
  }

  toggle(id,date) {
    return this.change(goals => {
      const goal = goals.find(g => g.id === id);
      if (!goal || !validCheckinDate(date) || date > checkinToday() || !checkinDue(goal,date))
        throw Error(t("请在今天或之前的计划日打卡。","Choose a scheduled day that is today or earlier."));
      const index = goal.checks.indexOf(date);
      if (index >= 0) goal.checks.splice(index,1);
      else { goal.checks.push(date); goal.checks.sort(); }
      rememberFinishes(goal);
    });
  }

  showFinishes(id) {
    if (!this.live || this.finishModal || !this.goals.some(g=>g.id===id)) return;
    this.finishModal = new MagnetFinishModal(this,id);
    this.finishModal.open();
  }

  chooseFinish(id,key) {
    return this.change(goals=>{
      const goal = goals.find(g=>g.id===id);
      if (!goal) throw Error(t("目标已不存在。","This goal no longer exists."));
      const finish = MAGNET_FINISHES.find(item=>item.key===key);
      if (key!=="auto" && (!finish || finish.at>unlockedAt(goal)))
        throw Error(t("还没有解锁这款外观。","This finish is still locked."));
      if (key===(goal.finish || "auto")) return false;
      if (key==="auto") delete goal.finish;
      else goal.finish=key;
    });
  }

  async markGoal(goal,date,view) {
    if (date!==this.day()) this.selectDay(date,view);
    if (goal.checks.includes(date) && !checkinDue(goal,date,undefined,false)) {
      view.refresh();
      const modal = new Modal(this.app);
      modal.setTitle(t("取消这次打卡？","Undo this check-in?"));
      modal.contentEl.createEl("p",{text:t(goal.name+" 在 "+date+" 已不属于计划，取消后无法再补打。",
        "“"+goal.name+"” is no longer scheduled for "+date+". If you undo this check-in, you won’t be able to log it again.")});
      const buttons = modal.contentEl.createDiv({cls:"modal-button-container"});
      button(buttons,t("保留记录","Keep check-in"),() => modal.close());
      button(buttons,t("取消打卡","Undo check-in"),async () => {
        await this.toggle(goal.id,date);
        modal.close();
      },{cls:"mod-warning"});
      modal.open();
      return;
    }
    try { await this.toggle(goal.id,date); }
    catch (e) { view.refresh(); throw e; }
  }

  openBack(goal,date) {
    const current = this.goals.find(g => g.id === goal.id);
    if (!this.live || !current || !validCheckinDate(date) || (!current.backs?.[date] && !checkinDue(current,date))) return;
    if (this.backModal) return;
    this.backModal = new StickerBackModal(this,current,date);
    this.backModal.open();
  }

  saveBack(id,date,original,entry) {
    return this.change(goals => {
      const goal = goals.find(g => g.id === id);
      if (!validCheckinDate(date) || !goal || (!goal.backs?.[date] && !checkinDue(goal,date)) ||
          JSON.stringify(original) !== JSON.stringify(goal.backs?.[date]))
        throw Error(t("这张贴纸已变动，请保留文字并重新打开。","This sticker changed. Keep a copy of your text and reopen it."));
      if (entry.text.trim() || entry.images.length || entry.notes.length) {
        if (JSON.stringify(entry) === JSON.stringify(original)) return false;
        (goal.backs ??= {})[date] = entry;
      } else {
        if (!original) return false;
        delete goal.backs?.[date];
        if (goal.backs && !Object.keys(goal.backs).length) delete goal.backs;
      }
    });
  }

  async followBackRename(from,to) {
    if (!from || !to || from === to) return;
    await this.pending;
    if (!this.live || this.loadError) return;
    const matches = path => insideFolder(path,from);
    const affected = entry => entry.images.some(matches) || entry.notes.some(matches);
    if (this.goals.some(g => Object.values(g.backs || {}).some(affected))) {
      await this.change(goals => {
        for (const goal of goals) for (const entry of Object.values(goal.backs || {})) {
          renameBackLinks(entry,from,to);
        }
      });
    }
    this.backModal?.followRename(from,to);
  }

  refreshBackFiles() {
    if (!this.live) return;
    this.backModal?.refreshFiles();
    for (const leaf of this.app.workspace.getLeavesOfType(CHECKIN_REPORT)) {
      if (!leaf.isDeferred && leaf.view?.section==="checkin" && leaf.view.page==="backs") leaf.view.refresh();
    }
  }

  async editOccurrence(goal,from,to) {
    // Menus, drag gestures and undo can outlive the goal they were opened on.
    const before = JSON.stringify(goal);
    let after, transfer;
    await this.change(goals => {
      const current = goals.find(g => g.id === goal.id);
      if (JSON.stringify(current) !== before) throw Error(t("目标或打卡记录已变动，请重新操作。","The goal or its check-ins have changed. Try again."));
      transfer = editCheckinDay(current,from,to);
      after = JSON.stringify(current);
    });
    if (!this.live) return;
    if (to && (this.day() !== to || from.slice(0,7) !== to.slice(0,7))) this.selectDay(to);
    const message = document.createDocumentFragment();
    const row = document.createElement("div");
    row.className = "sj-m-undo";
    message.appendChild(row);
    const change = to
      ? t((transfer ? "打卡记录" : "贴纸")+"已移至 "+to,(transfer ? "Check-in" : "Sticker")+" moved to "+to)
      : t("已删除 "+from+" 这一次","Deleted the occurrence on "+from);
    row.createSpan({text:goal.name+" · "+change});
    const undo = button(row,t("撤销","Undo"),async () => {
      await this.change(goals => {
        const index = goals.findIndex(g => g.id === goal.id);
        if (JSON.stringify(goals[index]) !== after) throw Error(t("目标已有新变动，无法撤销这次操作。","The goal has changed since then. This action can no longer be undone."));
        goals[index] = JSON.parse(before);
      });
      notice.hide();
      if (this.live && to && this.day() === to) this.selectDay(from);
    });
    undo.addEventListener("click",event => event.stopPropagation());
    const notice = new Notice(message,9000);
  }

  placeMagnets(date,moves) {
    return this.change(goals => {
      for (const [id,x,y] of moves) {
        const goal = goals.find(g => g.id===id);
        if (!goal || !validCheckinDate(date) || date>checkinPlanEnd(checkinToday()) || !checkinDue(goal,date))
          throw Error(t("请在目标的计划日内调整冰箱贴。","Rearrange stickers on a scheduled day."));
        if (![x,y].every(n => Number.isFinite(n) && n>=0 && n<=1)) throw Error(t("位置超出范围","Sticker position is out of bounds."));
        goal.magnetSpots = {...goal.magnetSpots,[date]:[+x.toFixed(4),+y.toFixed(4)]};
      }
    });
  }

  saveGoal(id,name,start,weekdays,magnet,cycle) {
    return this.change(goals => {
      const title = name.trim();
      if (!title || title.length > 48 || /[\r\n]/.test(title)) throw Error(t("请填写 1 至 48 个字符的目标名称。","Enter a goal name between 1 and 48 characters."));
      if (goals.some(g => g.id !== id && g.name.toLocaleLowerCase() === title.toLocaleLowerCase()))
        throw Error(t("已经有同名目标，请检查已归档目标或换个名称。","A goal with this name already exists. Check archived goals or choose another name."));
      const existing = id ? goals.find(g => g.id===id) : null;
      if (id && (!existing || existing.archived)) throw Error(t("请先恢复目标再进行编辑。","Restore this goal before editing it."));
      const today = checkinToday();
      if (!existing && (!validCheckinDate(start) || start>today)) throw Error(t("首次打卡日请选今天或过去的日期。","Choose today or an earlier date for the first check-in."));
      const rule = cycle===undefined ? existing?.cycle : cycle;
      if (rule!=null && !validCheckinCycle(rule,existing?.start || start,existing ? today : start))
        throw Error(t("请填写有效的周期起点，打卡和休息天数都应为正整数。","Choose a valid start date and enter whole numbers greater than zero for active and rest days."));
      const days = rule ? existing?.weekdays || CHECKIN_WEEK : CHECKIN_WEEK.filter(d => weekdays.includes(d));
      if (!days.length) throw Error(t("请至少选择一个打卡日。","Select at least one check-in day."));
      const used = new Set(goals.filter(g => g.id!==id).map(g => g.magnet));
      if (magnet && (used.has(magnet) || !magnetInfo(magnet))) throw Error(t("这枚冰箱贴已占用，请换一枚。","This sticker is already in use. Choose another."));
      const goal = existing || {id:stamp(),start,periods:[],archived:false,checks:[]};
      goal.name = title;
      goal.magnet = magnet || goal.magnet || chooseMagnet(title,used);
      goal.weekdays = [...days];
      if (rule) goal.cycle = {...rule};
      else delete goal.cycle;
      setSchedule(goal,existing ? today : start,days,goal.cycle);
      if (!existing) goals.push(goal);
    });
  }

  archive(id,archived) {
    return this.change(goals => {
      const goal = goals.find(g => g.id === id);
      if (!goal) throw Error(t("目标已不存在。","This goal no longer exists."));
      goal.archived = archived;
      setSchedule(goal,checkinToday(),archived ? [] : goal.weekdays,archived ? null : goal.cycle);
    });
  }

  deleteGoal(goal) {
    // A queued edit or check-in may have changed the record since confirmation opened.
    return this.change(goals => {
      const index = goals.findIndex(g => g.id === goal.id);
      if (index < 0) throw Error(t("目标已不存在。","This goal no longer exists."));
      if (JSON.stringify(goals[index]) !== JSON.stringify(goal))
        throw Error(t("目标或打卡记录有变动，请重新确认删除。","The goal or its check-ins have changed. Confirm deletion again."));
      goals.splice(index,1);
    });
  }

  async writeDay(date) {
    await this.pending;
    if (this.loadError) throw this.loadError;
    if (!validCheckinDate(date) || date > checkinToday() || !this.goals.some(g => checkinDue(g,date)))
      throw Error(t("所选日期没有打卡计划。","No check-ins are scheduled for this day."));
    await this.plugin.serialize(async () => {
      const file = await this.plugin.dayFile(date);
      await this.app.vault.process(file,source => checkinSummary(source,date,this.goals));
    });
    new Notice(t("已更新 " + date + " 日记的「打卡记录」","Updated check-ins in the daily note for "+date+"."),2200);
  }

  async manage() {
    await this.ready;
    if (this.loadError) throw this.loadError;
    new CheckinManager(this).open();
  }
  async addGoal() {
    await this.ready;
    if (this.loadError) throw this.loadError;
    new CheckinEditor(this).open();
  }

  refresh() {
    for (const leaf of this.app.workspace.getLeavesOfType(CHECKIN_REPORT)) {
      if (leaf.view?.section!=="checkin" && leaf.view?.today===this.today) continue;
      if (!leaf.isDeferred) leaf.view?.refresh?.();
    }
    this.dayModal?.refresh();
    this.finishModal?.render();
    for (const modal of this.managers) modal.render();
    this.updateNavigation();
  }

  async openView(type) {
    await this.ready;
    if (this.opening.has(type)) return this.opening.get(type);
    const operation = (async () => {
      const ws = this.app.workspace;
      this.plugin.folderBrowser?.collapse();
      let leaf = ws.getLeavesOfType(type).find(l => l.getRoot() === ws.rootSplit);
      if (!leaf) {
        leaf = ws.getLeaf("tab");
        if (!leaf) throw Error(t("无法新建视图，请检查工作区布局。","Couldn’t open the view. Check your workspace layout."));
        await leaf.setViewState({type,active:true});
      }
      await ws.revealLeaf(leaf);
      return leaf;
    })();
    this.opening.set(type,operation);
    try { return await operation; }
    finally { this.opening.delete(type); }
  }

  async report(section) {
    const leaf = await this.openView(CHECKIN_REPORT);
    if (section) leaf.view.switchSection?.(section);
    this.app.workspace.setActiveLeaf(leaf,{focus:true});
  }
  day() {
    return this.selectedDate || checkinToday();
  }
  selectDay(date,origin) {
    const today = checkinToday();
    if (!validCheckinDate(date) || (date > today && date > checkinPlanEnd(today))) return;
    // Navigation is independent of the cutoff for recording completions.
    this.selectedDate = date === today ? "" : date;
    for (const leaf of this.app.workspace.getLeavesOfType(CHECKIN_REPORT)) {
      if (!leaf.isDeferred && leaf.view !== origin) leaf.view?.onDayChanged?.(date);
    }
  }
  async openDay(date) {
    await this.ready;
    if (!this.live || !validCheckinDate(date) || date > checkinPlanEnd(checkinToday())) return;
    if (this.loadError) throw this.loadError;
    if (this.dayModal) return;
    this.selectDay(date);
    this.dayModal = new CheckinDayModal(this,date);
    try { this.dayModal.open(); }
    catch (error) { this.dayModal = null; throw error; }
  }
  async history() {
    const leaf = await this.openView(HISTORY_VIEW);
    this.app.workspace.setActiveLeaf(leaf,{focus:true});
  }
  mountNavigation() {
    const explorer = this.app.workspace.containerEl;
    const trees = new Set(explorer.querySelectorAll('.workspace-leaf-content[data-type="file-explorer"] .nav-files-container'));
    for (const [tree,nav] of this.navs) {
      if (!trees.has(tree)) { nav.root.remove(); this.navs.delete(tree); }
    }
    for (const tree of trees) {
      const existing = this.navs.get(tree);
      if (existing) {
        if (tree.previousElementSibling !== existing.root) tree.before(existing.root);
        continue;
      }
      const root = tree.ownerDocument.createElement("nav");
      root.className = "sj-system-nav";
      root.setAttr("aria-label",this.name);
      const top = root.createDiv({cls:"sj-sys-top"});
      const reports = button(top,this.reportTitle,() => this.report(),{cls:"sj-sys-row",icon:"chart-column"});
      const lockButton=button(top,t("立即锁定所有文件夹和私密空间","Lock all folders and private spaces now"),()=>this.plugin.privacy.lock(),{cls:"sj-sys-icon sj-lock-all",icon:"lock",iconOnly:true});
      lockButton.classList.toggle("sj-can-lock",Boolean(this.plugin.privacy?.active()));
      button(top,this.name+t(" 菜单"," menu"),event => this.navigationMenu(event),{cls:"sj-sys-icon",icon:"ellipsis",iconOnly:true});
      tree.before(root);
      this.navs.set(tree,{root,reports,lockButton});
    }
    this.updateNavigation();
  }

  updateNavigation() {
    if (!this.navs.size) return;
    const selected = this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit)?.view?.getViewType() === CHECKIN_REPORT;
    for (const {reports} of this.navs.values()) {
      reports.setAttr("aria-current",String(selected));
    }
  }

  navigationMenu(event) {
    this.menu?.hide();
    const menu = this.menu = new Menu();
    const add = (name,icon,run) => menu.addItem(item => item.setTitle(name).setIcon(icon)
      .onClick(() => Promise.resolve().then(run).catch(report)));
    for (const [key,,icon] of REPORT_SECTIONS) add(reportMenuLabel(key),icon,() => this.report(key));
    menu.addSeparator();
    if (this.plugin.privacy.active()) add(t("立即锁定全部","Lock all now"),"lock",()=>this.plugin.privacy.lock());
    add(t("管理打卡目标","Manage goals"),"settings-2",() => this.manage());
    menu.addSeparator();
    add(t("问题与事项","Questions and items"),"layers",() => this.history());
    add(t("记一笔","Add a quick note"),"notebook-pen",()=>new QuickEntry(this,checkinToday()).open());
    add(t("今日日记","Today’s daily note"),"calendar-days",async () => {
      const file = await this.plugin.dayFile(checkinToday());
      await this.app.workspace.getLeaf("tab").openFile(file);
    });
    menu.showAtMouseEvent(event);
  }
}

function checkinFrequency(days,cycle) {
  if (cycle) return t("打卡 "+cycle.active+" 天，休息 "+cycle.rest+" 天",cycle.active+" on, "+cycle.rest+" off");
  if (days.length === 7) return t("每天","Daily");
  if (days.join() === "1,2,3,4,5") return t("工作日","Weekdays");
  if (days.join() === "6,7") return t("周末","Weekends");
  return uiEnglish ? days.map(d => weekdayLabel(d-1)).join(", ") : "周" + days.map(d => HABIT_DAYS[d-1]).join("、");
}

class CheckinManager extends Modal {
  constructor(system) { super(system.app); this.system = system; }
  onOpen() {
    this.setTitle(t("管理打卡目标","Manage goals"));
    this.modalEl.addClass("sj-goal-modal");
    this.system.managers.add(this);
    this.render();
  }
  render() {
    const el = this.contentEl;
    const scroll = el.scrollTop;
    el.empty();
    const goals = this.system.goals;
    const heading = el.createDiv({cls:"sj-goal-head"});
    heading.createSpan({text:t("归档会停止计划，已有记录仍会计入报表。","Archiving stops the schedule. Past check-ins still count in reports.")});
    button(heading,t("新建目标","New goal"),() => this.system.addGoal(),{cls:"mod-cta"});
    if (!goals.length) el.createDiv({cls:"sj-goal-empty",text:t("还没有目标，可以先从一件每天都想做的小事开始。","No goals yet. Start with a small daily habit.")});
    for (const archived of [false,true]) {
      const list = goals.filter(g => g.archived === archived);
      if (!list.length) continue;
      el.createDiv({cls:"sj-goal-title",text:(archived ? t("已归档","Archived") : t("使用中","Active")) + " · " + list.length});
      for (const goal of list) {
        const row = el.createDiv({cls:"sj-goal-row"});
        goalMagnet(row,goal);
        const label = row.createDiv();
        label.createEl("strong",{text:goal.name});
        const count = goal.checks.length;
        label.createDiv({text:checkinFrequency(goal.weekdays,goal.cycle)+" · "+(goal.cycle?.anchor || goal.start)+
          t(" 起 · 已打卡 "+count+" 次"," · "+count+(count===1 ? " check-in" : " check-ins"))});
        const actions = row.createSpan({cls:"sj-goal-actions"});
        if (!archived) button(actions,t("编辑","Edit"),() => new CheckinEditor(this.system,goal).open());
        button(actions,archived ? t("恢复","Restore") : t("归档","Archive"),() => this.system.archive(goal.id,!archived));
        const remove = button(actions,t("删除","Delete"),() => this.confirmDelete(goal),{cls:"sj-goal-delete"});
        remove.setAttr("aria-label",t("删除目标「"+goal.name+"」","Delete goal “"+goal.name+"”"));
      }
    }
    el.scrollTop = scroll;
  }
  confirmDelete(goal) {
    const dialog = this.confirmation = new Modal(this.app);
    dialog.setTitle(t("删除打卡目标？","Delete goal?"));
    const target = dialog.contentEl.createDiv({cls:"sj-goal-target"});
    goalMagnet(target,goal);
    target.createEl("strong",{text:goal.name});
    const count = goal.checks.length;
    dialog.contentEl.createEl("p",{text:count
      ? t("将永久删除这个目标和 "+count+" 条打卡记录，报表会重新统计。已写入日记的内容会保留。",
          "This permanently deletes the goal and "+count+(count===1 ? " check-in" : " check-ins")+". Reports will update. Your daily notes will stay unchanged.")
      : t("这个目标还没有打卡记录。删除后无法恢复，已写入日记的内容会保留。","This goal has no check-ins. Deleting it is permanent. Your daily notes will stay unchanged.")});
    if (unlockedAt(goal)) dialog.contentEl.createEl("p",{text:t("这个目标收藏的冰箱贴外观也会一起删除。","This goal’s collected finishes will also be deleted.")});
    const backs = Object.keys(goal.backs || {}).length;
    if (backs) dialog.contentEl.createEl("p",{text:t("同时删除 "+backs+" 条贴纸背面记录。库内的图片和笔记会保留。",
      "This will also delete "+backs+" sticker "+(backs===1?"entry":"entries")+". Vault images and notes will be kept.")});
    const foot = dialog.contentEl.createDiv({cls:"modal-button-container"});
    const cancel = button(foot,t("取消","Cancel"),() => dialog.close());
    button(foot,t("永久删除","Delete permanently"),async () => {
      cancel.disabled = true;
      try {
        await this.system.deleteGoal(goal);
        new Notice(t("已删除目标「"+goal.name+"」","Deleted goal “"+goal.name+"”"),2200);
      } finally {
        dialog.close();
      }
    },{cls:"mod-warning"});
    dialog.onClose = () => { this.confirmation = null; };
    dialog.open();
    cancel.focus();
  }
  onClose() {
    this.confirmation?.close();
    this.system.managers.delete(this);
    this.contentEl.empty();
  }
}

function checkinSchedulePicker(form,goal,today) {
  const modeBar = form.createDiv({cls:"sj-goal-head sj-repeat-mode"});
  modeBar.createSpan({text:t("重复方式","Repeat")});
  const tabs = modeBar.createDiv({cls:"sj-repeat-tabs",attr:{role:"group","aria-label":t("重复方式","Repeat")}});
  const byWeek = button(tabs,t("按周重复","Weekly"),()=>selectMode(false));
  const byCycle = button(tabs,t("按天循环","Cycle"),()=>selectMode(true));
  const dateLabel = form.createEl("label");
  const caption = dateLabel.createSpan();
  const start = dateLabel.createEl("input",{attr:{type:"date",min:goal?.start || "1900-01-01",max:today,required:"true"}});
  start.value = goal?.start || today;
  let anchor = goal?.cycle?.anchor || today;
  let cycling = !!goal?.cycle;
  const weekly = form.createDiv({cls:"sj-repeat-week"});
  const heading = weekly.createDiv({cls:"sj-goal-head"});
  heading.createSpan({text:t("每周打卡日","Check-in days")});
  const presets = heading.createDiv({cls:"sj-goal-picks"});
  const group = weekly.createDiv({cls:"sj-goal-week",attr:{role:"group","aria-label":t("每周打卡日","Check-in days")}});
  const days = new Set(goal?.weekdays || CHECKIN_WEEK);
  const drawWeek = () => CHECKIN_WEEK.forEach(day => group.children[day-1].setAttr("aria-pressed",String(days.has(day))));
  for (const day of CHECKIN_WEEK) {
    const dayButton = button(group,weekdayLabel(day-1,!uiEnglish),() => {
      if (days.has(day)) days.delete(day); else days.add(day);
      drawWeek();
    });
    dayButton.setAttr("aria-label",weekdayLabel(day-1));
  }
  for (const preset of [CHECKIN_WEEK,CHECKIN_WEEK.slice(0,5),[6,7]]) {
    button(presets,checkinFrequency(preset),() => {
      days.clear();
      preset.forEach(day => days.add(day));
      drawWeek();
    });
  }
  drawWeek();

  const cycleBox = form.createDiv({cls:"sj-repeat-cycle"});
  const fields = cycleBox.createDiv({cls:"sj-cycle-fields"});
  const numberField = (label,initial) => {
    const field = fields.createEl("label");
    field.createSpan({text:label});
    const input = field.createEl("input",{attr:{type:"number",step:"1",min:"1",required:"true","aria-label":label+t("天数"," days")}});
    input.value = String(initial);
    field.createSpan({text:t("天","days")});
    return input;
  };
  const active = numberField(t("连续打卡","Active"),goal?.cycle?.active ?? 2);
  const rest = numberField(t("休息","Rest"),goal?.cycle?.rest ?? 1);
  const readCycle = () => ({active:Number(active.value),rest:Number(rest.value),anchor:start.value});
  if (goal) button(fields.createDiv({cls:"sj-goal-picks"}),t("从今天开始","Start today"),()=>{ start.value=today; preview(); });
  const calendar = cycleBox.createDiv({cls:"sj-cycle-preview"});
  function preview() {
    calendar.empty();
    if (!cycling) return;
    const rule = readCycle();
    if (!validCheckinCycle(rule,goal?.start || start.value,today)) {
      calendar.createDiv({cls:"sj-goal-note",text:t("请选择有效日期，天数请填大于 0 的整数。","Choose a valid date and enter whole numbers greater than zero.")});
      return;
    }
    const previewDays = Math.min(14, Number(checkinPlanEnd(today).slice(8)) - Number(today.slice(8)) + 1);
    const line = calendar.createDiv({cls:"sj-cycle-caption"});
    line.createEl("strong",{text:previewDays < 14 ? t("本月剩余安排","Rest of this month") : t("未来 14 天","Next 14 days")});
    const length = rule.active+rule.rest;
    line.createSpan({text:t("每 "+length+" 天循环",length+"-day cycle")});
    const grid = calendar.createDiv({cls:"sj-cycle-days"});
    for (let i=0;i<previewDays;i++) {
      const date = habitShift(today,i);
      const due = cycleOffset(rule,date)<rule.active;
      const day = i===0 ? t("今天","Today") : Number(date.slice(5,7))+"/"+Number(date.slice(8));
      const title = date+" "+weekdayLabel((new Date(date).getUTCDay()+6)%7)+" · "+(due?t("打卡","Check in"):t("休息","Rest"));
      const cell = grid.createDiv({cls:due ? "is-due" : "is-rest",attr:{title,"aria-label":title}});
      cell.createSpan({text:day});
      cell.createEl("b",{text:due ? t("打卡","On") : t("休","Rest")});
    }
  }
  const note = form.createDiv({cls:"sj-goal-note"});
  function selectMode(useCycle) {
    if (goal && cycling && !useCycle) anchor=start.value;
    if (goal && cycling!==useCycle) start.value=useCycle ? anchor : goal.start;
    cycling=useCycle;
    byWeek.setAttr("aria-pressed",String(!cycling));
    byCycle.setAttr("aria-pressed",String(cycling));
    weekly.hidden=cycling;
    cycleBox.hidden=!cycling;
    active.disabled=rest.disabled=!cycling;
    start.disabled=!!goal && !cycling;
    caption.setText(cycling ? t("周期起点（第一天打卡）","Cycle start (first check-in)") : t("开始日期","Start date"));
    note.setText(goal ? t("修改从今天起生效，以前的计划和打卡记录保留。","Changes apply from today. Earlier plans and check-ins stay unchanged.") :
      cycling ? t("从起点连续排期，跨周不重置。休息日不计入完成率。","The cycle continues across weeks. Rest days don’t count toward your completion rate.") : t("从开始日期算起，每个计划日打卡一次。过去的计划日可以补打卡。","Check in once per scheduled day. You can also log past check-ins."));
    preview();
  }
  start.oninput=active.oninput=rest.oninput=preview;
  selectMode(cycling);
  return () => ({start:goal?.start || start.value,weekdays:[...days],cycle:cycling ? readCycle() : null});
}

class CheckinEditor extends Modal {
  constructor(system,goal) {
    super(system.app);
    this.system = system;
    this.goal = goal;
  }
  onOpen() {
    const goal = this.goal;
    const today = checkinToday();
    this.setTitle(goal ? t("编辑打卡目标","Edit goal") : t("新建打卡目标","New goal"));
    this.modalEl.addClass("sj-goal-modal");
    const form = this.contentEl.createEl("form",{cls:"sj-goal-form"});
    const name = form.createEl("label",{text:t("目标名称","Goal name")}).createEl("input",{
      type:"text",attr:{placeholder:t("例如 阅读 20 分钟","e.g. Read for 20 minutes"),maxlength:"48",required:"true"}
    });
    name.value = goal?.name || "";
    const magnet = magnetPicker(form,name,this.system.goals,goal);
    const schedule = checkinSchedulePicker(form,goal,today);
    const foot = form.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),() => this.close());
    const submit = foot.createEl("button",{cls:"mod-cta",text:goal ? t("保存修改","Save changes") : t("创建目标","Create goal"),attr:{type:"submit"}});
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        const {start,weekdays,cycle} = schedule();
        await this.system.saveGoal(goal?.id,name.value,start,weekdays,magnet(),cycle);
        this.close();
      } catch (e) { report(e); submit.disabled = false; }
    };
    name.focus();
    name.select();
  }
  onClose() { this.contentEl.empty(); }
}


const MAGNET_ART = [
  ["english","英语","<path fill='#3372d9' d='M3 13Q3 5 11 5H29Q37 5 37 13V23Q37 31 29 31H19L11 36Q9 37 9 35L10 31Q3 30 3 23Z'/><path fill='#398ef8' stroke='none' d='M4 13Q4 6 11 6H29Q36 6 36 13V21Q36 28 29 28H11Q4 28 4 21Z'/><path stroke='#9ce8ff' stroke-width='2.1' d='M6.8 11.5Q7.8 8 12 8H19'/><path stroke='#fffdf3' stroke-width='3.5' d='M17 12.3H10V24.4H17M10.4 18.3H16M22 24.4V12.3L30 24.4V12.3'/><path fill='#ffdf5d' d='M32 2.6L33.3 6L37 7.4L33.3 8.8L32 12.4L30.6 8.8L27 7.4L30.6 6Z' stroke-width='1.1'/>"],
  ["vocab","背单词","<rect x='5' y='5.5' width='23.5' height='27' rx='3.8' fill='#45bdba' transform='rotate(-11 17 19)'/><path d='M7.4 10L14 8.6' stroke='#a0fcde' stroke-width='2.1'/><g transform='rotate(9 23 21)'><rect x='11.5' y='6.5' width='23.5' height='29' rx='4' fill='#ffb43d'/><rect x='12.4' y='7.4' width='21.7' height='24.8' rx='3.2' fill='#ffe98d' stroke='none'/><path d='M16 11H22' stroke='#ffffea' stroke-width='2.2'/><path d='M16.8 27.7L22.3 13.8Q23.1 11.7 24 13.8L29.4 27.7M19.2 22.7H27' stroke='#904034' stroke-width='3.35'/><path d='M26 6.5V14.5L29 12.5L32 14.5V6.5Z' fill='#ff7d74' stroke-width='1.2'/></g>"],
  ["listening","练听力","<path fill='#9185f3' d='M3.7 22V19C3.7-2 36.3-2 36.3 19V22H31V19C31 5 9 5 9 19V22Z'/><path stroke='#eeeaff' stroke-width='2.2' d='M8.8 12.3Q12 6.5 20 6.5'/><rect x='2.8' y='19' width='9.7' height='14.3' rx='4.4' fill='#a592ff'/><rect x='27.5' y='19' width='9.7' height='14.3' rx='4.4' fill='#a592ff'/><rect x='8' y='17.2' width='6.3' height='18' rx='3.1' fill='#fb99c2'/><rect x='25.7' y='17.2' width='6.3' height='18' rx='3.1' fill='#fb99c2'/><path stroke='#fff2ea' d='M10.8 20V24M28.7 20V24'/><path d='M21 26.5V15.5L25 17.9' stroke-width='2.6'/><ellipse cx='19.2' cy='27' rx='3.2' ry='2.7' fill='#ffdf59' stroke-width='1.3' transform='rotate(-16 19.2 27)'/>"],
  ["speaking","练口语","<path d='M20 28V36M13.2 36H26.8' stroke-width='3.1'/><path d='M7.5 18V20C7.5 34 32.5 34 32.5 20V18' stroke-width='2.5'/><rect x='11' y='3' width='18' height='23' rx='9' fill='#ff836f'/><path fill='#ffb25f' stroke='none' d='M12 12V14H28V12C28 1.2 12 1.2 12 12Z'/><path d='M15 9Q16.4 6.1 20 6.1' stroke='#ffefd0' stroke-width='2.25'/><path d='M11 12H15M11 15H14M29 12H25M29 15H26' stroke-width='1.6'/><g transform='translate(20 19) scale(0.79)'><g stroke='none'><ellipse fill='#ff9990' cx='-6.5' cy='1.8' rx='1.9' ry='1.2'/><ellipse fill='#ff9990' cx='6.5' cy='1.8' rx='1.9' ry='1.2'/><ellipse fill='#493234' cx='-4.5' cy='0' rx='1.3' ry='1.6'/><ellipse fill='#493234' cx='4.5' cy='0' rx='1.3' ry='1.6'/></g><path stroke='#493234' d='M-1.8 1Q0 3.7 1.8 1'/></g><path d='M3.2 6L5.6 8.7M2.8 13L5 13.1M36.8 6L34.4 8.7M37.2 13L35 13.1' stroke='#f38e33' stroke-width='2.1'/>"],
  ["course","上课","<path fill='#ffe9ad' d='M8 19V25.2C8 38.5 32 38.5 32 25.2V19Z'/><path fill='#444a82' d='M8 15V24Q20 20 32 24V15Z'/><path fill='#6475c8' d='M3 12Q1.4 11 3 10.2L18.7 4.2Q20 3.6 21.4 4.2L37 10.2Q38.4 11.1 37 12L21.3 18.8Q20 19.4 18.7 18.8Z'/><path stroke='#b7c9ff' stroke-width='1.9' d='M9 10.8L18.7 7'/><path d='M20 11.2L34.5 14V21' stroke='#ffe374' stroke-width='1.9'/><ellipse fill='#ffcf4d' cx='20' cy='11' rx='2.4' ry='1.8' stroke-width='1.2'/><path fill='#ffc338' d='M33 22Q34.8 18.5 36.4 22L37.5 28H31.8Z' stroke-width='1.35'/><g transform='translate(20 27.3) scale(1.02)'><g stroke='none'><ellipse fill='#ff9990' cx='-6.5' cy='1.8' rx='1.9' ry='1.2'/><ellipse fill='#ff9990' cx='6.5' cy='1.8' rx='1.9' ry='1.2'/><ellipse fill='#493234' cx='-4.5' cy='0' rx='1.3' ry='1.6'/><ellipse fill='#493234' cx='4.5' cy='0' rx='1.3' ry='1.6'/></g><path stroke='#493234' d='M-1.8 1Q0 3.7 1.8 1'/></g>"],
  ["focus","专注","<path fill='#ff6457' d='M4 22.4C4 13 11 8 20 8S36 13 36 22.4C36 32 29.6 36 20 36S4 32 4 22.4Z'/><path fill='#78c953' d='M18 7Q17.4 4.7 19.3 2.8L22.5 3.7L21.4 7Q27 4 31 8L24 10Q27 11.8 27.6 14Q22 14 19.5 11Q16 14 12.7 13.7L15 10Q11.4 10.5 9 8Q13 5 18 7Z'/><path d='M7.1 19Q7.8 16.1 10.4 14.7' stroke='#ffc2a7' stroke-width='2.5'/><g transform='translate(20 19.2) scale(1.08)'><g stroke='none'><ellipse fill='#ff9990' cx='-6.5' cy='1.8' rx='1.9' ry='1.2'/><ellipse fill='#ff9990' cx='6.5' cy='1.8' rx='1.9' ry='1.2'/><ellipse fill='#493234' cx='-4.5' cy='0' rx='1.3' ry='1.6'/><ellipse fill='#493234' cx='4.5' cy='0' rx='1.3' ry='1.6'/></g><path stroke='#493234' d='M-1.8 1Q0 3.7 1.8 1'/></g><path d='M4.4 23.5Q20 27.8 35.6 23.5L34 29.1Q20 34 6 29.1Z' fill='#fff5d8' stroke-width='1.45'/><path d='M9 25V27M14 25.9V28.4M26 25.9V28.4M31 25V27' stroke-width='1.4'/><path d='M17.3 25.5L20 29L22.7 25.5Z' fill='#e94131' stroke-width='1.2'/>"],
  ["code","编程","<rect x='5.2' y='5.3' width='29.6' height='24.7' rx='3.5' fill='#829bd9'/><rect x='8' y='8' width='24' height='19' rx='1.8' fill='#2e3554' stroke-width='1.3'/><path d='M15 13.5L10.8 17.5L15 21.5M25 13.5L29.2 17.5L25 21.5' stroke='#77f6bb' stroke-width='2.65'/><path d='M22 11.5L18 23.5' stroke='#ffe66b' stroke-width='2.55'/><path fill='#d2e4ff' d='M3.5 30H36.5Q38.7 30 36.9 32.3L35 34.2Q34.2 35 32 35H8Q5.8 35 5 34.2L3.1 32.3Q1.3 30 3.5 30Z'/><path d='M16.5 30.8H23.5' stroke='#768ed0' stroke-width='2'/>"],
  ["review","复习","<g transform='rotate(-6 20 20)'><rect x='6' y='5.5' width='28' height='31' rx='4' fill='#51c7bc'/><rect x='9' y='9.5' width='22' height='24.2' rx='1.9' fill='#fff9df' stroke-width='1.2'/><path d='M14 11Q12.5 11 12.5 9.5V7Q12.5 5.6 14 5.6H16.6C16.6 1 23.4 1 23.4 5.6H26Q27.5 5.6 27.5 7V9.5Q27.5 11 26 11Z' fill='#ffbd44'/><path d='M16 8H21.5' stroke='#fff9d6' stroke-width='1.65'/><path d='M12 16.2L14.1 18.3L17.5 14.1M12 23.1L14.1 25.2L17.5 21M12 30L14.1 32.1L17.5 27.9' stroke='#299c70' stroke-width='2.35'/><path d='M21 16H28M21 23H27M21 30H26' stroke='#82685a' stroke-width='2.1'/></g>"],
  ["draw","画画","<path fill='#ffce74' fill-rule='evenodd' d='M20.7 5C10.5 5 3 12.5 3 21.4C3 34 15 38 22.3 35.9C26.1 34.9 25.1 31.5 25 29.2C24.9 26 28.5 26.4 31.7 25.9C39.7 24.7 36.1 5 20.7 5ZM12.3 25.5C15.7 24.7 17.8 30.4 14.4 31.3C10.7 32.4 8.9 26.4 12.3 25.5Z'/><g stroke-width='1.1'><circle cx='9.3' cy='18.8' r='3' fill='#f56059'/><circle cx='15.8' cy='12.3' r='3' fill='#69ce80'/><circle cx='24' cy='11.8' r='3' fill='#508dfa'/><circle cx='29.4' cy='18.8' r='2.8' fill='#ca73f1'/></g><path d='M21 24.5L33.3 4.4Q35.2 1.8 36.9 3.3Q38.6 4.4 36.5 7.1L24.6 26.8Z' fill='#de7448'/><path d='M21.5 21.3L26.2 24.4L23.3 28.8L18.7 26Z' fill='#d3e8ff' stroke-width='1.35'/><path d='M19.5 25.5Q15.4 26.5 16 31.3L14.4 34Q24.4 34 23 28Z' fill='#648efb'/>"],
  ["diary","写日记","<rect x='4.5' y='4.5' width='25.6' height='31.5' rx='4.2' fill='#9c79cf'/><rect x='5.5' y='30.2' width='24' height='4.7' rx='2.3' fill='#ffefcc' stroke-width='1.15'/><path fill='#d3afff' d='M8.8 4.5H27.2Q30.1 4.5 30.1 7.5V29.6H8.4Q6 29.6 4.5 31.8V9Q4.5 4.5 8.8 4.5Z'/><path d='M9.8 5V29.1' stroke='#8054af'/><path d='M14 8H22.8' stroke='#fff4fb' stroke-width='2.3'/><path d='M19.4 15C15 10.2 9.4 17.2 19.4 23C29.4 17.2 23.8 10.2 19.4 15Z' fill='#fa7898' stroke-width='1.4'/><path d='M12.3 30.5V37L15.1 35.3L17.9 37V30.5Z' fill='#fa7898' stroke-width='1.2'/><g transform='rotate(16 31 20)'><rect x='28' y='7' width='6' height='20' rx='2' fill='#ffbf49'/><rect x='28' y='5.5' width='6' height='5' rx='1.6' fill='#ff8178' stroke-width='1.4'/><path fill='#fff6cd' d='M28 26H34L31 32Z' stroke-width='1.5'/><path d='M30.1 13V21.8' stroke='#fff8c8' stroke-width='1.45'/></g>"],
  ["gym","健身","<path fill='#7474bc' d='M6 18C3 6 8 3 20 3S37 6 34 18L30 25L24 20L28 14Q31 7.6 20 8.2T12 14L16 20L10 25Z'/><path fill='none' d='M9 11Q8.5 6 16 5.9' stroke='#b8ceff' stroke-width='2.1'/><path fill='#ff9050' d='M10 36Q3 30 6 22Q9 14 20 14T34 22Q37 30 30 36Z'/><path fill='#f46d48' d='M7 28Q20 37 33 28Q32 32 29.5 35H10.5Q8 32.5 7 28Z' stroke='none'/><path fill='none' d='M10 22Q11 19 15 18' stroke='#ffecaa' stroke-width='2.5'/><g transform='translate(20 24)'><ellipse cx='-6.5' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='6.5' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='-5' cy='0' rx='1.4' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='5' cy='0' rx='1.4' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M-1.9 1.5q1.9 2.8 3.8 0' stroke='#492f31' stroke-width='1.55'/></g>"],
  ["run","跑步","<rect x='18.2' y='5' width='5' height='6' rx='1' fill='#88a8bc' stroke='#624238'/><rect x='15.5' y='2.5' width='10.5' height='4.5' rx='1.5' fill='#ff945a' stroke='#624238'/><path fill='#ffd254' d='M26 12L31 6L35.5 10L31 15Z'/><path fill='none' d='M3 15H10M2.5 21H8M4 27H9' stroke='#624238' stroke-width='2.4'/><circle cx='21.5' cy='22.5' r='14.7' fill='#3dc49b' stroke='#624238'/><circle cx='21.5' cy='22.5' r='10.9' fill='#fffadf' stroke='#624238'/><path fill='#ffc150' d='M21.5 22.5V12.6Q28 12.5 31 20Z' stroke='none'/><path fill='none' d='M21.5 13.9v1M21.5 30v1M12.7 22.5h1.3M29 22.5h1.3' stroke='#624238' stroke-width='1.6'/><path fill='none' d='M16 20L21.5 22.5L27 16.8' stroke='#624238' stroke-width='2.5'/><circle cx='21.5' cy='22.5' r='1.4' fill='#ff664a' stroke='none'/><path fill='none' d='M12 13.6Q14 11.2 17.2 10.7' stroke='#a5ffe2' stroke-width='1.8'/>"],
  ["cycling","骑行","<circle cx='10' cy='25.6' r='7.8' fill='#87cded' stroke='#624238'/><circle cx='10' cy='25.6' r='5.1' fill='#fff9e9' stroke='none'/><path fill='none' d='M4.8 21.3l1.4-1.2' stroke='#fff' stroke-width='1.4'/><circle cx='30' cy='25.6' r='7.8' fill='#87cded' stroke='#624238'/><circle cx='30' cy='25.6' r='5.1' fill='#fff9e9' stroke='none'/><path fill='none' d='M24.8 21.3l1.4-1.2' stroke='#fff' stroke-width='1.4'/><path fill='none' d='M10 25.6L15.5 14.9L25 14.5L18.6 25.6ZM14 10.5L18.6 25.6M30 25.6L23.3 8L28 6.8' stroke='#624238' stroke-width='3.8'/><path fill='none' d='M10 25.6L15.5 14.9L25 14.5L18.6 25.6ZM14 10.5L18.6 25.6M30 25.6L23.3 8L28 6.8' stroke='#ff754e' stroke-width='1.85'/><path fill='none' d='M10.5 10H16.5M28 6.9Q30 6 30 9' stroke='#624238' stroke-width='3.3'/><path fill='none' d='M18.6 25.6L17 29.5H15.5' stroke='#624238' stroke-width='1.95'/><circle cx='18.6' cy='25.6' r='2.25' fill='#ffe07d' stroke='#624238'/><circle cx='10' cy='25.6' r='1.2' fill='#624238' stroke='none'/><circle cx='30' cy='25.6' r='1.2' fill='#624238' stroke='none'/>"],
  ["swim","游泳","<path fill='#3995d9' d='M4 17C4 9 6 5 13 5H27Q36 5 36 17L32 16Q32 9 26.5 9H13.5Q8 9 8 16ZM16 18Q20 14 24 18V14Q20 11 16 14Z'/><path fill='#ffb145' d='M4.5 14Q6 10 12 11L16 12Q20 13 18 18L16 22Q14 25 9 24Q3 23 3.4 18Z'/><path fill='#40bcf5' d='M6.3 16.5Q7 12 13.5 14.5Q17.2 15 14 20Q12.8 22.3 8 20.5Q6 19.8 6.3 16.5Z' stroke='#624238'/><path fill='none' d='M8.8 17.7L10.8 15.8' stroke='#fff' stroke-width='1.4'/><g transform='translate(40 0) scale(-1 1)'><path fill='#ffb145' d='M4.5 14Q6 10 12 11L16 12Q20 13 18 18L16 22Q14 25 9 24Q3 23 3.4 18Z'/><path fill='#40bcf5' d='M6.3 16.5Q7 12 13.5 14.5Q17.2 15 14 20Q12.8 22.3 8 20.5Q6 19.8 6.3 16.5Z' stroke='#624238'/><path fill='none' d='M8.8 17.7L10.8 15.8' stroke='#fff' stroke-width='1.4'/></g><path fill='#59d7f0' d='M3 27Q7 31 11.5 27Q16 31 20 27Q24.5 31 28.5 27Q33 31 37 27V33Q33 37 28.5 33Q24.5 37 20 33Q16 37 11.5 33Q7 37 3 33Z' stroke='#2874ab' stroke-width='1.6'/>"],
  ["yoga","瑜伽","<g transform='rotate(-16 20 20)'><path fill='#b690f6' d='M4 20V14Q5 8 12 8H26Q34 8 35 16L35 24Q35 31 29 31H11Q4 30 4 23Z'/><path fill='#9468d0' d='M5 22Q5 30 11 30H28L32 24Z' stroke='none'/><path fill='none' d='M8 14Q9 11 14 11H23' stroke='#ead6ff' stroke-width='2.5'/><ellipse cx='29' cy='20' rx='6.8' ry='11' fill='#e5c2ff' stroke='#624238'/><path fill='none' d='M29 30.8Q22 30 22.5 20Q22.5 11 28.8 12Q33 13 33 20Q33 27.8 29 27Q25.5 26 25.8 20Q25.8 15.8 28.5 16.5Q30.4 17 30 21.7' stroke='#704783' stroke-width='1.5'/><path fill='#67dcba' d='M17 8H22.5Q16 15 21 31H15.3Q11 17 17 8Z'/><path fill='#b490f4' d='M3 25H16Q16 28 20 31H30L5 31Q2 31 3 25Z'/><path fill='none' d='M5 27.7H13' stroke='#e9c8ff' stroke-width='1.7'/></g>"],
  ["meditate","冥想","<path fill='#b07ee4' d='M19 32Q3 30 3 15Q17 14 19 32Z'/><path fill='#fc95d2' d='M19 30Q5 25 9 8Q19 10 19 30Z'/><g transform='translate(40 0) scale(-1 1)'><path fill='#b07ee4' d='M19 32Q3 30 3 15Q17 14 19 32Z'/><path fill='#fc95d2' d='M19 30Q5 25 9 8Q19 10 19 30Z'/></g><path fill='#ffbbe2' d='M20 31Q5 23 20 3Q35 23 20 31Z'/><path fill='none' d='M16 14Q17 10.5 19 9' stroke='#ffedf9' stroke-width='2.2'/><path fill='#ed78b4' d='M20 31Q12 22 3 23Q8 36 20 31Z'/><g transform='translate(40 0) scale(-1 1)'><path fill='#ed78b4' d='M20 31Q12 22 3 23Q8 36 20 31Z'/></g><path fill='#69d6c1' d='M4 33Q12 31 20 33T36 33Q32 38 20 35T4 33Z' stroke='#457e79' stroke-width='1.3'/><g transform='translate(20 19)'><ellipse cx='-4.9' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='4.9' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><path fill='none' d='M-5.1 0q1.7 2.6 3.4 0M1.7 0q1.7 2.6 3.4 0' stroke='#492f31' stroke-width='1.6'/><path fill='none' d='M-1.9 1.5q1.9 2.8 3.8 0' stroke='#492f31' stroke-width='1.55'/></g>"],
  ["steps","走路","<g transform='translate(2 8) scale(.94 .94)'><path fill='#4bdfca' d='M6 22Q0 12 5 9Q11 6 14 13Q16 16 12 20Q10 23 12 26Q13 31 9 31Q4.5 31 5.5 26Z'/><circle cx='13.2' cy='5.5' r='2.7' fill='#4bdfca' stroke='#624238'/><circle cx='7.8' cy='4.7' r='1.7' fill='#4bdfca' stroke='#624238'/><circle cx='3.3' cy='6.5' r='1.5' fill='#4bdfca' stroke='#624238'/><path fill='none' d='M6 16Q5 13 8 12' stroke='#cafff4' stroke-width='1.9'/></g><g transform='translate(38.5 .4) scale(-.96 .96)'><path fill='#ff9b63' d='M6 22Q0 12 5 9Q11 6 14 13Q16 16 12 20Q10 23 12 26Q13 31 9 31Q4.5 31 5.5 26Z'/><circle cx='13.2' cy='5.5' r='2.7' fill='#ff9b63' stroke='#624238'/><circle cx='7.8' cy='4.7' r='1.7' fill='#ff9b63' stroke='#624238'/><circle cx='3.3' cy='6.5' r='1.5' fill='#ff9b63' stroke='#624238'/><path fill='none' d='M6 16Q5 13 8 12' stroke='#ffe4af' stroke-width='1.9'/></g>"],
  ["sleep","早睡","<g transform='rotate(-8 20 23)'><path fill='#aca8fc' d='M4 18Q1 9 10 12Q21 9 30 12Q38 9 35 17Q37 22 35 29Q39 38 30 35Q20 38 10 35Q1 38 4 30Q2 23 4 18Z'/><path fill='#fff6da' d='M8 16Q20 12 31 16Q34 24 31 31Q20 34 8 31Q5 23 8 16Z' stroke='#7662a5' stroke-width='1.15'/><path fill='none' d='M10 19L14 17.9' stroke='#fff' stroke-width='2'/><g transform='translate(19.5 23)'><ellipse cx='-7.1' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='7.1' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><path fill='none' d='M-7.3 0q1.7 2.6 3.4 0M3.8999999999999995 0q1.7 2.6 3.4 0' stroke='#492f31' stroke-width='1.6'/><path fill='none' d='M-1.9 1.5q1.9 2.8 3.8 0' stroke='#492f31' stroke-width='1.55'/></g></g><path fill='none' d='M24.5 4H34L24.5 15H34.5' stroke='#624238' stroke-width='5'/><path fill='none' d='M24.5 4H34L24.5 15H34.5' stroke='#ffd35a' stroke-width='2.4'/><path fill='none' d='M13 4.5H17L13 9H17' stroke='#8161c3' stroke-width='1.8'/>"],
  ["tooth","刷牙","<path fill='#fff7db' d='M5 19C0 10 5 3 11 5Q15 7 19 5C26 2 30 11 25 19Q24 29 21 33Q17 38 16.5 29Q16 23 14.7 23Q13.1 23 12.3 30Q11.4 38 8 33Q5 28 5 19Z'/><path fill='#92d6df' d='M6 18Q7 29 10 33Q7 33 6 24Q4 18 6 18Z' stroke='none'/><path fill='none' d='M7.5 11Q7.5 8 11 8.6' stroke='#fff' stroke-width='2.2'/><g transform='translate(14 14)'><ellipse cx='-6.1' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='6.1' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='-4.6' cy='0' rx='1.4' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='4.6' cy='0' rx='1.4' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M-1.9 1.5q1.9 2.8 3.8 0' stroke='#492f31' stroke-width='1.55'/></g><g transform='rotate(15 31 20)'><rect x='24' y='9' width='9' height='10' rx='2' fill='#72e7de' stroke='#624238'/><path fill='none' d='M25 12.2H29M25 15.4H29' stroke='#458786' stroke-width='1.2'/><rect x='30.5' y='7' width='4.5' height='29' rx='2.2' fill='#ff7c82' stroke='#624238'/><path fill='none' d='M32.8 24V31' stroke='#ffdccc' stroke-width='1.9'/></g>"],
  ["weight","体重","<rect x='3.5' y='4' width='33' height='32' rx='6' fill='#51d8c3' stroke='#624238'/><path fill='#2eb69e' d='M4.5 27Q8 33 20 32Q32 33 35.5 27V30Q35 35 30 35H10Q5 35 4.5 30Z' stroke='none'/><path fill='#fff9e3' d='M8.2 11Q20 2.7 31.8 11L28 18.8Q20 16 12 18.8Z'/><path fill='none' d='M13 11.5L14 13M20 9.4V11M27 11.5L26 13' stroke='#624238' stroke-width='1.3'/><path fill='none' d='M20 16.8L23.7 10.4' stroke='#ef5653' stroke-width='2.3'/><circle cx='20' cy='16.8' r='1.8' fill='#624238' stroke='none'/><path fill='none' d='M6.8 13.5V19' stroke='#c7fff5' stroke-width='2.2'/><g transform='translate(20 24.5)'><ellipse cx='-8.2' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='8.2' cy='2.5' rx='1.9' ry='1.2' fill='#ff8c88' stroke='none'/><ellipse cx='-6.7' cy='0' rx='1.4' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='6.7' cy='0' rx='1.4' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M-1.9 1.5q1.9 2.8 3.8 0' stroke='#492f31' stroke-width='1.55'/></g>"],
  ["alarm","早起","<path fill='none' d='M20 8V4M17 4H23M10 11L13 15M30 11L27 15M12 30L9 36M28 30L31 36' stroke='#624238' stroke-width='3.1'/><path fill='#ff7773' d='M4 15C-1 8 8-1 15 5L6 15Q5 16 4 15Z M36 15C41 8 32-1 25 5L34 15Q35 16 36 15Z'/><path fill='none' d='M5.6 9Q6.3 7 8.5 6M32 6L34 8' stroke='#ffe1c4' stroke-width='1.7'/><circle cx='20' cy='21.5' r='14.6' fill='#48c6c0'/><circle cx='20' cy='21.5' r='11.7' fill='#fffbde' stroke-width='1.3'/><path fill='none' d='M14 14.8L20 20L27 14' stroke='#52352e' stroke-width='2.2'/><circle cx='20' cy='20' r='1.7' fill='#ff716c' stroke-width='1'/><g fill='#492f31' stroke='none'><ellipse cx='13.5' cy='27.1' rx='1.9' ry='1.2' fill='#ff957e'/><ellipse cx='15' cy='25' rx='1.25' ry='1.55'/><ellipse cx='26.5' cy='27.1' rx='1.9' ry='1.2' fill='#ff957e'/><ellipse cx='25' cy='25' rx='1.25' ry='1.55'/></g><path fill='none' d='M18.35 26q1.65 2.4 3.3 0' stroke='#492f31' stroke-width='1.4'/>"],
  ["clean","打扫","<path fill='#75c9fa' d='M15 22L30.5 4.2Q32.5 2.2 34.6 4.4Q36 6 34.6 7.8L19.2 25Z'/><path fill='none' d='M29 8.2L31.7 5.3' stroke='#dbfffc' stroke-width='1.9'/><path fill='#ffda68' d='M4 24Q12 23 17 16L25 23Q22 31 14 37Q11 36 8 34L11 31L6.7 32.5Q3 29 3 25Q3 24 4 24Z'/><path fill='#ffb53d' d='M4 27Q7 29 11 29L7 31.7Q5 30 4 27M10 34Q14 32 20 26Q18 32 14 36Q12 35 10 34Z' stroke='none'/><path fill='none' d='M6.6 28Q13 26 16 22M13.5 32L18 27' stroke='#ac652d' stroke-width='1.4'/><path fill='#ef7c87' d='M14 18L17 15Q18 14 19 15L26 21Q27 22 26 23L23 26Z'/><g transform='translate(9 10) scale(1)'><path fill='#ffde4f' d='M0-6Q1.4-1.5 5 0Q1.25 1.4 0 6Q-1.5 1.3-5 0Q-1.5-1 0-6Z' stroke-width='1.4'/></g><g transform='translate(30 30) scale(0.95)'><path fill='#7befe6' d='M0-6Q1.4-1.5 5 0Q1.25 1.4 0 6Q-1.5 1.3-5 0Q-1.5-1 0-6Z' stroke-width='1.4'/></g><circle cx='25' cy='34' r='1.2' fill='#ffc13a' stroke='none'/>"],
  ["skincare","护肤","<rect x='15' y='6' width='5' height='8' rx='1' fill='#fbbc57'/><path fill='#ff7c92' d='M11 6Q11 3 14 3H25Q29 3 30 8L27 9L24 7H12Q11 7 11 6Z'/><rect x='11' y='10' width='13' height='6' rx='1.7' fill='#ffad4a'/><path fill='#ff99bb' d='M11 14H24C27 14 29 17 29 20V33Q29 37 25 37H10Q6 37 6 33V20C6 16 9 14 11 14Z'/><path fill='#eb638f' d='M7 31Q17 35 28 31V33Q28 36 25 36H10Q7 36 7 33Z' stroke='none'/><path fill='none' d='M10 22V20Q10 17.5 13 17.5' stroke='#fff3f4' stroke-width='2.5'/><g fill='#492f31' stroke='none'><ellipse cx='10.5' cy='28.1' rx='1.9' ry='1.2' fill='#ff957e'/><ellipse cx='12' cy='26' rx='1.25' ry='1.55'/><ellipse cx='23.5' cy='28.1' rx='1.9' ry='1.2' fill='#ff957e'/><ellipse cx='22' cy='26' rx='1.25' ry='1.55'/></g><path fill='none' d='M15.35 27q1.65 2.4 3.3 0' stroke='#492f31' stroke-width='1.4'/><path fill='#6ee5e9' d='M32 12C30 16 27 18 27 21A5 5 0 1 0 37 21C37 18 34 16 32 12Z'/><path fill='none' d='M30 20L31 18.7' stroke='#ecffff' stroke-width='1.9'/>"],
  ["medicine","按时吃药","<rect x='8' y='4' width='21' height='7.5' rx='2' fill='#b497fb'/><path fill='none' d='M13 5.8V9M18.5 5.8V9M24 5.8V9' stroke='#7951ba' stroke-width='1.7'/><path fill='#ffa63c' d='M11 11H26V13Q31 15 31 19V32Q31 36 27 36H10Q6 36 6 32V19Q6 15 11 13Z'/><rect x='6' y='17' width='25' height='15' rx='1.5' fill='#fff9df'/><path fill='#e84e5d' d='M15 19H20V22H23V27H20V30H15V27H12V22H15Z' stroke='none'/><path fill='none' d='M11 15L13 14' stroke='#ffe49a' stroke-width='1.8'/><path fill='#fff7ea' d='M23 30L30 23Q33 20 36 23Q39 26 36 29L29 36Q26 39 23 36Q20 33 23 30Z'/><path fill='#48cfc0' d='M26.5 26.5L30 23Q33 20 36 23Q39 26 36 29L32.5 32.5Z'/><path fill='none' d='M31 25L32.4 23.8' stroke='#dffff8' stroke-width='1.6'/>"],
  ["savings","存钱","<circle cx='21' cy='9.5' r='6.6' fill='#ffca39'/><circle cx='21' cy='9.5' r='4.1' fill='#ffe276' stroke='#db9329' stroke-width='1.6'/><path fill='none' d='M21 7.5V11' stroke='#b7742b' stroke-width='1.9'/><path fill='none' d='M31 20Q37.8 20 37 16Q36.6 13 34.5 14.4Q32.6 16 36.5 18.5' stroke='#624238' stroke-width='1.65'/><path fill='#ff98a9' d='M6 20Q7 16 10 15L8 10Q12 9 16 13Q28 11 32 19Q36 26 30 31L29 36H25L24 33Q17 35 13 32L12 36H8L8 31Q4 29 4 25Z'/><path fill='none' d='M16.5 15.7L24 15.7' stroke='#824149' stroke-width='2.1'/><path fill='none' d='M26 17Q29 18 29.5 20' stroke='#ffe5e4' stroke-width='1.8'/><rect x='2.8' y='21' width='9' height='8.8' rx='3.5' fill='#ff637f'/><path fill='none' d='M5.6 24.5V26M8.8 24.5V26' stroke='#71353b' stroke-width='1.2'/><circle cx='13' cy='20' r='1.65' fill='#4b3038' stroke='none'/><path fill='#ff7283' d='M15 24C16 21 22 21 21 24C21 27 15 27 15 24Z' stroke='none'/><path fill='none' d='M12.5 27Q14 29.5 16.5 27' stroke='#62373e' stroke-width='1.5'/>"],
  ["budget","记账","<rect x='6' y='3' width='28' height='34' rx='5' fill='#6ed0bf'/><path fill='#419b9f' d='M7 31Q8 34 11 34H29Q32 34 33 31Q33 36 29 36H11Q7 36 7 31Z' stroke='none'/><rect x='10' y='6.5' width='20' height='10' rx='2' fill='#fff8d3' stroke-width='1.4'/><g fill='#492f31' stroke='none'><ellipse cx='13.5' cy='12.6' rx='1.9' ry='1.2' fill='#ff957e'/><ellipse cx='15' cy='10.5' rx='1.25' ry='1.55'/><ellipse cx='26.5' cy='12.6' rx='1.9' ry='1.2' fill='#ff957e'/><ellipse cx='25' cy='10.5' rx='1.25' ry='1.55'/></g><path fill='none' d='M18.35 11.5q1.65 2.4 3.3 0' stroke='#492f31' stroke-width='1.4'/><rect x='10' y='19.5' width='5.7' height='5.5' rx='1.25' fill='#fcfffd' stroke-width='1.4'/><rect x='10' y='27' width='5.7' height='5.5' rx='1.25' fill='#fcfffd' stroke-width='1.4'/><rect x='17' y='19.5' width='5.7' height='5.5' rx='1.25' fill='#fcfffd' stroke-width='1.4'/><rect x='17' y='27' width='5.7' height='5.5' rx='1.25' fill='#fcfffd' stroke-width='1.4'/><rect x='24' y='19.5' width='5.7' height='5.5' rx='1.25' fill='#ffe066' stroke-width='1.4'/><rect x='24' y='27' width='5.7' height='5.5' rx='1.25' fill='#ff8282' stroke-width='1.4'/><path fill='none' d='M25.4 22.25H28.4M26.9 20.75V23.75M25.6 29H28M25.6 30.8H28' stroke='#744232' stroke-width='1.05'/>"],
  ["phone","少玩手机","<rect x='8' y='3' width='24' height='34' rx='4.8' fill='#535069'/><rect x='10.8' y='6' width='18.4' height='26' rx='2.2' fill='#97e4fa' stroke='none'/><path fill='#cff6ff' d='M11 8Q11 6 13 6H26L11 22Z' stroke='none'/><rect x='16' y='4.9' width='8' height='2.3' rx='1' fill='#535069' stroke='none'/><path fill='none' d='M17 34.4H23' stroke='#f9eaf9' stroke-width='1.8'/><circle cx='20' cy='19' r='12.5' fill='#ff675e'/><circle cx='20' cy='19' r='8.3' fill='#fff8e8' stroke-width='1.3'/><path fill='none' d='M13.5 12.5L26.5 25.5' stroke='#ff675e' stroke-width='4.3'/><path fill='none' d='M10.5 16Q11.3 12.8 14.5 10.8' stroke='#ffd7af' stroke-width='1.7'/>"],
  ["cook","做饭","<path fill='#e85a48' d='M21 16L31.3 4.3Q33.5 1.6 36 4.1Q38.1 6.5 36 8.6L24.4 19Z'/><circle cx='33.8' cy='6.5' r='1.2' fill='#fff6d0' stroke='none'/><circle cx='17.4' cy='22.4' r='14.6' fill='#65747a'/><circle cx='17.4' cy='22.4' r='11.9' fill='#465468' stroke='#333647' stroke-width='1.25'/><path fill='#fffce7' d='M8 20Q6.8 15 13 15Q15 10 20 13Q28 13 26 20Q32 25 24 29C22 34 13 34 12 29Q3.5 28 8 20Z' stroke='#f8e1ba' stroke-width='1.2'/><circle cx='17.5' cy='22' r='6.8' fill='#ffcc34' stroke='#ed942a' stroke-width='1.3'/><path fill='none' d='M14 18Q15.8 16.6 17 16.9' stroke='#fff9b4' stroke-width='1.6'/><path fill='none' d='M14.5 21V22M20.5 21V22M16 23.2Q17.5 25.2 19 23.2' stroke='#603436' stroke-width='1.45'/>"],
  ["guitar","练吉他","<path fill='#e38b38' d='M7 21Q10 21 11 16C12 12 17 11 21 14L26 19C29 24 27 27 23 28Q20 28 19 32C17 38 10 38 6 34C1 30 2 23 7 21Z'/><path fill='#ffcd68' d='M8 19Q11 19 12 15C14 10 19 11 23 15C28 20 28 24 23 26Q20 26 18 30C16 36 11 36 6.5 32C1 27 2 21 8 19Z'/><path fill='none' d='M6.2 25Q7.5 22.2 10 22.4' stroke='#fff6c2' stroke-width='2.2'/><path fill='none' d='M8.5 26.8L12.5 30.8' stroke='#96502e' stroke-width='2.7'/><path fill='#d68650' d='M17.5 18L29 6L34 11L22 22Z'/><path fill='none' d='M21 18L32 7' stroke='#fff1c8' stroke-width='1.25'/><circle cx='16.7' cy='22.4' r='4.3' fill='#713c32' stroke='#ad5a2e' stroke-width='1.6'/><path fill='#e37551' d='M27 8L33 2.8L37.3 7L32 13Z'/><path fill='none' d='M27.5 5L29 6.5M31 2.8L32 4M34 12.5L35 13.6M36.5 9L37.5 10' stroke='#624238' stroke-width='1.85'/><g transform='translate(8 9) scale(0.78)'><path fill='#ffcc49' d='M0-6Q1.4-1.5 5 0Q1.25 1.4 0 6Q-1.5 1.3-5 0Q-1.5-1 0-6Z' stroke-width='1.4'/></g>"],
  ["piano","练琴","<path fill='#a492e4' d='M3 15Q3 12 6 12H34Q37 12 37 15V32Q37 35 34 35H6Q3 35 3 32Z'/><rect x='5.5' y='17' width='29' height='15' rx='1.5' fill='#fffcf1' stroke-width='1.35'/><path fill='none' d='M11.3 18V31M17 18V31M23 18V31M28.7 18V31' stroke='#574453' stroke-width='1.35'/><rect x='9.5' y='16.7' width='3.6' height='9.1' rx='0.8' fill='#443e54' stroke='none'/><rect x='15.2' y='16.7' width='3.6' height='9.1' rx='0.8' fill='#443e54' stroke='none'/><rect x='26.9' y='16.7' width='3.6' height='9.1' rx='0.8' fill='#443e54' stroke='none'/><path fill='none' d='M6 14.8H10' stroke='#fff1fa' stroke-width='1.4'/><path fill='#57d8c4' d='M15 10V5L26 2.7V10Q25.7 13.5 21 12.4Q18 9 23 8.1V6L17.8 7.3V12.4C17 16 10 15 11.5 12Q12 10 15 10Z' stroke-width='1.4'/><g transform='translate(32.4 7) scale(0.67)'><path fill='#ffde4f' d='M0-6Q1.4-1.5 5 0Q1.25 1.4 0 6Q-1.5 1.3-5 0Q-1.5-1 0-6Z' stroke-width='1.4'/></g>"],
  ["book","翻翻书","<path fill='#4f9bee' d='M3 12Q3 9 6 9Q14 8 20 12Q26 8 34 9Q37 9 37 12V30Q37 33 34 33Q26 32 23 34Q20 37 17 34Q12 32 6 33Q3 33 3 30Z'/><path fill='#fff7d9' d='M6 8Q6 6 8 6Q15 6 20 10Q25 6 32 6Q34 6 34 8V28Q34 29 32 29Q25 29 20 32Q15 29 8 29Q6 29 6 27Z'/><path fill='#ffe5ac' d='M7 25Q14 25 20 29Q26 25 33 25V28Q25 28 20 31Q15 28 7 28Z' stroke='none'/><path fill='none' d='M20 10V17M20 27V31' stroke='#cc9f67' stroke-width='1.4'/><path fill='none' d='M10 12Q13 12 16 14M24 14L27 13' stroke='#8bbee4' stroke-width='1.6'/><path fill='#ff6d6f' d='M27 7Q29 6 31 6V16L29 14L27 16Z'/><ellipse cx='12.3' cy='23.9' rx='2.1' ry='1.3' fill='#ff958a' stroke='none'/><ellipse cx='27.7' cy='23.9' rx='2.1' ry='1.3' fill='#ff958a' stroke='none'/><ellipse cx='14' cy='21' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='26' cy='21' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M18 22.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/>"],
  ["moon","月牙星","<path fill='#ffcc4c' d='M20 3Q23 3 21 6C14 18 25 28 34 22Q38 20 36 25A17 17 0 1 1 20 3Z'/><path fill='#ffa83e' d='M5 24Q16 42 35 24C30 40 10 40 5 24' stroke='none'/><path fill='none' d='M8 14Q10 9 15 8' stroke='#fff9c4' stroke-width='2.5'/><ellipse cx='7.3' cy='23.9' rx='2.1' ry='1.3' fill='#ff9175' stroke='none'/><ellipse cx='18.7' cy='23.9' rx='2.1' ry='1.3' fill='#ff9175' stroke='none'/><ellipse cx='9' cy='21' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='17' cy='21' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M11 22.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/><path fill='#ffb74f' d='M29 4Q30 2 31 4L32 8L36 10Q38 11 36 12L32 13L30 17Q29 19 28 17L27 13L23 11Q21 10 23 9L27 8Z'/><circle cx='29' cy='10' r='1.6' fill='#fff3a4' stroke='none'/>"],
  ["water","水滴仔","<path fill='#59c9fc' d='M18 4Q20 1 22 4C28 12 35 18 34 25C32 41 8 41 6 25C5 18 12 12 18 4Z'/><path fill='#3d9ae5' d='M7 24Q19 42 33 23C33 40 8 40 7 24Z' stroke='none'/><path fill='none' d='M11 20Q12 17 16 13' stroke='#e1fcff' stroke-width='3'/><circle cx='18.5' cy='10' r='1.25' fill='#e1fcff' stroke='none'/><ellipse cx='13.3' cy='26.9' rx='2.1' ry='1.3' fill='#ff99a9' stroke='none'/><ellipse cx='26.7' cy='26.9' rx='2.1' ry='1.3' fill='#ff99a9' stroke='none'/><ellipse cx='15' cy='24' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='25' cy='24' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M18 25.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/>"],
  ["cat","橘猫","<path fill='#ffa849' d='M5 18Q2 9 5 5Q9 3 15 10Q20 8 25 10Q31 3 35 5Q38 9 35 18C41 33 27 35 20 35C13 35 -1 33 5 18Z'/><path fill='#ff928f' d='M7 14Q6 10 7 8L12 12ZM33 14Q34 10 33 8L28 12Z' stroke='none'/><path fill='#d77435' d='M14 11L17 10Q18 19 14 11M18 10H22Q20 22 18 10M23 10L26 11Q22 19 23 10' stroke='none'/><path fill='#fff3d6' d='M7 29Q13 22 20 23Q27 22 33 29C27 36 13 36 7 29Z' stroke='none'/><ellipse cx='11' cy='25' rx='2.3' ry='1.5' fill='#f68771' stroke='none'/><ellipse cx='29' cy='25' rx='2.3' ry='1.5' fill='#f68771' stroke='none'/><ellipse cx='14' cy='22' rx='1.55' ry='2' fill='#492f31' stroke='none'/><ellipse cx='26' cy='22' rx='1.55' ry='2' fill='#492f31' stroke='none'/><path fill='#492f31' d='M18 23Q20 22 22 23L20 25Z' stroke='none'/><path fill='none' d='M20 25Q18 28.5 16 26M20 25Q22 28.5 24 26M3 22L7 23M3 27L7 26M37 22L33 23M37 27L33 26' stroke='#624238' stroke-width='1.5'/>"],
  ["strawberry","小草莓","<path fill='#ff6170' d='M20 10C36 5 40 19 29 31Q20 43 11 31C0 19 4 5 20 10Z'/><path fill='#eb475e' d='M7 21Q19 39 34 18Q33 26 25 33Q20 38 15 33Q9 27 7 21' stroke='none'/><path fill='#85ca55' d='M16 9Q9 8 9 5Q15 4 18 7Q20 0 23 4L23 8Q28 4 32 7Q31 9 26 10Q31 13 29 15Q24 15 22 13Q20 20 17 13Q11 16 10 14Q10 11 16 9Z'/><path fill='none' d='M10 19L11 17M30 18L31 20M16 29L17 30M24 29L23 30' stroke='#fff6b2' stroke-width='2.2'/><ellipse cx='13.3' cy='24.9' rx='2.1' ry='1.3' fill='#ffad93' stroke='none'/><ellipse cx='26.7' cy='24.9' rx='2.1' ry='1.3' fill='#ffad93' stroke='none'/><ellipse cx='15' cy='22' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='25' cy='22' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M18 23.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/>"],
  ["cactus","仙人掌","<path fill='#75c985' d='M14 29V23Q3 23 3 14C3 10 9 10 9 14Q9 18 14 17V10C14 1 26 1 26 10V19Q31 19 31 16V13C31 9 37 9 37 13V16Q37 25 26 25V29Z'/><path fill='none' d='M17 11V9M22 8L22 10M7 17L6 15M34 14V15' stroke='#d9f599' stroke-width='1.7'/><ellipse cx='14.8' cy='18.9' rx='2.1' ry='1.3' fill='#ffac89' stroke='none'/><ellipse cx='25.2' cy='18.9' rx='2.1' ry='1.3' fill='#ffac89' stroke='none'/><ellipse cx='16.5' cy='16' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='23.5' cy='16' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M18 17.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/><path fill='#ff9767' d='M10 27H30L28 34Q27 37 24 37H16Q13 37 12 34Z'/><rect x='8' y='24' width='24' height='5' rx='2' fill='#ffc582'/><path fill='none' d='M16 32H21' stroke='#ffe9b4' stroke-width='1.8'/>"],
  ["rocket","小火箭","<g transform='rotate(38 20 20)'><path fill='#ffb139' d='M15 30Q14 36 20 40Q26 36 25 30Z'/><path fill='#fff7a0' d='M17 31Q18 35 20 36Q22 35 23 31Z' stroke='none'/><path fill='#ff6871' d='M13 18Q6 21 8 31.5L14 28H26L32 31.5Q34 21 27 18Z'/><path fill='#fff3d8' d='M14 30Q5 13 18 1Q20 -1 22 1Q35 13 26 30Z'/><path fill='#ff6871' d='M12 10Q13 6 18 1Q20 -1 22 1Q27 6 28 10Z'/><circle cx='20' cy='19' r='6' fill='#75d9f6' stroke='#624238'/><path fill='none' d='M17 18L19 16' stroke='#fff' stroke-width='2'/><rect x='14' y='28' width='12' height='4' rx='1.7' fill='#9a8cd5'/></g>"],
  ["toast","黄油吐司","<path fill='#e9964f' d='M6 18Q-1 13 6 7C12 2 28 2 34 7Q41 13 34 18V31Q34 36 29 36H11Q6 36 6 31Z'/><path fill='#fff1be' d='M9 17C2 12 10 7 20 7S38 12 31 17V30Q31 33 28 33H12Q9 33 9 30Z' stroke='#bf6d38'/><g transform='rotate(-13 20 13)'><rect x='14' y='9' width='12' height='8' rx='2.5' fill='#ffcf38'/><path fill='none' d='M17 12H20' stroke='#fffcb8' stroke-width='1.8'/></g><ellipse cx='13.3' cy='25.9' rx='2.1' ry='1.3' fill='#ff9683' stroke='none'/><ellipse cx='26.7' cy='25.9' rx='2.1' ry='1.3' fill='#ff9683' stroke='none'/><ellipse cx='15' cy='23' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='25' cy='23' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M18 24.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/>"],
  ["flower","雏菊","<path fill='#fff7df' d='M15 9C15 0 25 0 25 9C32 2 38 11 31 15C40 15 40 25 31 25C38 32 29 38 25 31C25 40 15 40 15 31C8 38 2 29 9 25C0 25 0 15 9 15C2 8 11 2 15 9Z'/><circle cx='20' cy='20' r='10' fill='#ffcc44' stroke='#624238'/><path fill='none' d='M15 15L18 14' stroke='#fff2a5' stroke-width='1.8'/><ellipse cx='14.3' cy='22.9' rx='2.1' ry='1.3' fill='#fa8c6e' stroke='none'/><ellipse cx='25.7' cy='22.9' rx='2.1' ry='1.3' fill='#fa8c6e' stroke='none'/><ellipse cx='16' cy='20' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><ellipse cx='24' cy='20' rx='1.45' ry='1.85' fill='#492f31' stroke='none'/><path fill='none' d='M18 21.5q2 3 4 0' stroke='#492f31' stroke-width='1.65'/>"],
  ["whale","蓝鲸","<path fill='#57bdf3' d='M27 24C28 19 27 14 29 14Q32 14 33 17Q36 14 38 17Q38 24 32 25Q29 35 17 35C4 35 1 26 4 19C8 8 25 10 27 24Z'/><path fill='#fff5dc' d='M5 27Q17 31 30 26Q25 36 12 33Q7 32 5 27Z' stroke='none'/><path fill='#4d9ae7' d='M20 25Q25 23 26 29Q22 32 20 28'/><path fill='none' d='M10 8Q8 4 5 6M14 7V3M18 8Q20 4 23 6' stroke='#50c6eb' stroke-width='2.8'/><path fill='none' d='M8 17L10 16' stroke='#d5fffa' stroke-width='1.9'/><ellipse cx='10' cy='22' rx='1.6' ry='2' fill='#492f31' stroke='none'/><ellipse cx='13' cy='25' rx='2.3' ry='1.3' fill='#ffa39c' stroke='none'/><path fill='none' d='M4 24Q6 26 8 24' stroke='#624238' stroke-width='1.55'/>"],
  ["camera","拍立得","<rect x='6' y='6' width='6' height='6' rx='2' fill='#ff7877'/><path fill='#ffeaaf' d='M13 11L16 6Q17 5 19 5H23Q25 5 26 6L29 11Z'/><rect x='3' y='10' width='34' height='24' rx='5' fill='#71ccbc'/><path fill='#fff3d8' d='M3 18V15Q3 10 8 10H32Q37 10 37 15V18Z'/><rect x='28' y='12' width='6' height='4' rx='1' fill='#ffcc43'/><circle cx='20' cy='23' r='10' fill='#fff5db' stroke='#624238'/><circle cx='20' cy='23' r='7.2' fill='#6c78bf' stroke='#624238'/><circle cx='17.7' cy='20.7' r='2.35' fill='#e8fcff' stroke='none'/><circle cx='23' cy='25.5' r='1.35' fill='#a7e7ff' stroke='none'/><circle cx='7' cy='23' r='1.8' fill='#ff727e' stroke='#624238'/>"],
  ["cherry","双樱桃","<path fill='#85cb55' d='M23 8Q17 16 6 8Q14 -1 23 8Z'/><path fill='none' d='M23 5Q21 15 10 23M23 5Q30 11 29 21' stroke='#57743f' stroke-width='2.7'/><circle cx='12' cy='27' r='8.9' fill='#ff6b7b' stroke='#624238'/><circle cx='28' cy='24' r='9.1' fill='#fb4f5f' stroke='#624238'/><path fill='none' d='M7 23L9 22M23 20L25 19' stroke='#ffe4cb' stroke-width='2.2'/><ellipse cx='8.6' cy='27' rx='1.15' ry='1.45' fill='#492f31' stroke='none'/><ellipse cx='15' cy='27' rx='1.15' ry='1.45' fill='#492f31' stroke='none'/><path fill='none' d='M10.5 29Q12 31 13.5 29' stroke='#492f31' stroke-width='1.45'/><ellipse cx='25' cy='24' rx='1.15' ry='1.45' fill='#492f31' stroke='none'/><ellipse cx='31.4' cy='24' rx='1.15' ry='1.45' fill='#492f31' stroke='none'/><path fill='none' d='M26.5 26Q28 28 29.5 26' stroke='#492f31' stroke-width='1.45'/>"],
  ["shoe","跑鞋","<path fill='#ff9279' d='M6 16L3 10Q2 7 5 7q2 0 5 7Z'/><path fill='#59d6ce' d='M4 27q-1-8 2-15 1-2 4 0 4 3 7 0l1-2q1-3 4 0l5 8q1 2 7 4 3 1 3 6-9 6-33-1Z'/><path fill='#ff725d' d='M4 19q8-2 10 9L4 27Z'/><path d='M20 13l-4 3m7 0-4 3m7 0-4 3' stroke='#fffbe6' fill='none' stroke-width='2.6'/><path fill='#ffcf4c' d='M11 22l6-4-1 4 5-1-8 6 1-4Z' stroke-width='1.1'/><path fill='#fff8df' d='M4 25q7 1 13 2 11 2 19-1 2 0 1 4-1 3-8 3H7q-4 0-4-4 0-3 1-4Z'/><path d='M8 30l-.5 2m5-2-.5 2m17-2-.5 2' fill='none' stroke-width='1.2'/>"],
  ["sun","小太阳","<path fill='#ffad37' d='M20 2l4 5 7-2 1 7 6 3-4 5 3 6-6 2-1 7-7-2-4 5-4-6-7 2-1-7-5-3 4-6-3-5 6-2 2-7 6 3Z'/><circle cx='20' cy='20' r='12.2' fill='#ffe65b'/><path d='M12 16q1-3 5-4' fill='none' stroke='#fffce0' stroke-width='2.7'/><g stroke='none' fill='#ff9165'><ellipse cx='13.8' cy='22.6' rx='2.3' ry='1.4'/><ellipse cx='26.2' cy='22.6' rx='2.3' ry='1.4'/></g><g fill='#51332e' stroke='none'><ellipse cx='15.5' cy='20.5' rx='1.3' ry='1.55'/><ellipse cx='24.5' cy='20.5' rx='1.3' ry='1.55'/></g><path d='M18 21.7q2 3 4 0' stroke='#51332e' stroke-width='1.45' fill='none'/>"],
  ["bunny","小白兔","<path fill='#fffaf4' d='M10 16Q3 3 10 2q5-1 8 12h4Q25 1 31 3q6 2-1 14 5 3 5 9 0 10-15 10T5 26q0-6 5-10Z'/><path d='M11 7l3 8M29 8l-3 7' fill='none' stroke='#ffa7bb' stroke-width='3.6'/><path d='M8 30q3 5 13 4 9 0 12-5-3 3-13 3-9 0-12-2Z' fill='#fbdacf' stroke='none'/><g fill='#ffa6b8' stroke='none'><ellipse cx='11.5' cy='27.5' rx='3.1' ry='2'/><ellipse cx='28.5' cy='27.5' rx='3.1' ry='2'/></g><g fill='#503132' stroke='none'><ellipse cx='13.5' cy='24' rx='1.7' ry='2'/><ellipse cx='26.5' cy='24' rx='1.7' ry='2'/></g><path d='M17 26q1.5 2.7 3 0 1.5 2.7 3 0' fill='none'/>"],
  ["peach","蜜桃","<path fill='#7bd96e' d='M20 12Q21 2 34 3q-3 10-14 9Z'/><path d='M19 12q0-5-4-8' stroke-width='2.5' fill='none'/><path fill='#ff8d9e' d='M20 11Q11 6 6 13q-7 10 6 19l8 5q3-3 9-6 11-7 6-17-5-8-15-3Z'/><path d='M6 21q3 8 10 10 8 3 17-6-2 4-9 7l-4 3Q7 29 6 21Z' fill='#fa6988' stroke='none'/><path d='M20 11q5 3 5 7' fill='none'/><path d='M9 17q1-3 5-3' stroke='#ffe9d9' stroke-width='3' fill='none'/><g stroke='none' fill='#ff5d76'><ellipse cx='12.8' cy='24.1' rx='2.3' ry='1.4'/><ellipse cx='27.2' cy='24.1' rx='2.3' ry='1.4'/></g><g fill='#51332e' stroke='none'><ellipse cx='14.5' cy='22' rx='1.3' ry='1.55'/><ellipse cx='25.5' cy='22' rx='1.3' ry='1.55'/></g><path d='M18 23.2q2 3 4 0' stroke='#51332e' stroke-width='1.45' fill='none'/>"],
  ["cup","热可可","<path d='M11 10q-2-2 0-4m8 3q-3-3 0-6m7 7q-2-2 0-4' stroke='#bb8062' stroke-width='2.4' fill='none'/><path fill='#ff986f' fill-rule='evenodd' d='M27 16h4q7 0 6 6-1 7-11 7ZM29 20l-1 5q5 0 5-4 0-1-4-1Z'/><path fill='#ff8169' d='M5 15q12 3 25 0l-1 10q-1 9-12 9T6 25Z'/><ellipse cx='17.5' cy='15.5' rx='12.5' ry='3' fill='#ffefd4'/><ellipse cx='17.5' cy='16.1' rx='9.6' ry='1.65' fill='#93523e' stroke='none'/><path fill='#a4e1ea' d='M4 32h28q-2 5-14 5T4 32Z'/><path d='M9 20l.5 2' stroke='#ffdcc0' stroke-width='2.3'/><g stroke='none' fill='#ffba9c'><ellipse cx='11.5' cy='26.3' rx='2.3' ry='1.4'/><ellipse cx='23.5' cy='26.3' rx='2.3' ry='1.4'/></g><g fill='#51332e' stroke='none'><ellipse cx='13.2' cy='24.2' rx='1.3' ry='1.55'/><ellipse cx='21.8' cy='24.2' rx='1.3' ry='1.55'/></g><path d='M15.5 25.4q2 3 4 0' stroke='#51332e' stroke-width='1.45' fill='none'/>"],
  ["planet","小土星","<g transform='rotate(-22 20 20)'><circle cx='20' cy='20' r='12.9' fill='#c493ff'/><path d='M12 14q2-4 7-4' stroke='#fae7ff' stroke-width='2.5' fill='none'/><path fill='#ffcd59' d='M8 16Q2 17 1 21q0 6 19 6t19-6q-1-4-7-5l1 4q5 3-13 3T7 20Z'/><path d='M13 29q7 4 13 0' stroke='#9c68e8' fill='none' stroke-width='2'/><g stroke='none' fill='#ffadc8'><ellipse cx='14.100000000000001' cy='19.1' rx='2.3' ry='1.4'/><ellipse cx='25.9' cy='19.1' rx='2.3' ry='1.4'/></g><g fill='#51332e' stroke='none'><ellipse cx='15.8' cy='17' rx='1.3' ry='1.55'/><ellipse cx='24.2' cy='17' rx='1.3' ry='1.55'/></g><path d='M18 18.2q2 3 4 0' stroke='#51332e' stroke-width='1.45' fill='none'/></g><path fill='#ffe269' stroke-width='1.2' d='M32 2l1.5 3.5L37 7l-3.5 1.5L32 12l-1.5-3.5L27 7l3.5-1.5Z'/>"],
  ["bear","小熊","<path fill='#ff7358' d='M10 28q10 4 20 0 4 2 2 7-11 4-24 0-2-5 2-7Z'/><path fill='#dc995e' d='M7 15Q0 11 5 6q5-5 10 2 5-2 10 0 5-7 10-2 5 5-2 9 4 12-3 15-10 5-20 0-7-3-3-15Z'/><path d='M8 11q-1-3 2-2m20 0q3-1 2 2' fill='none' stroke='#ad6343' stroke-width='2.8'/><g stroke='none'><ellipse fill='#fff0c2' cx='20' cy='24' rx='6.1' ry='5.2'/><g fill='#ff997f'><ellipse cx='10.5' cy='23' rx='2.5' ry='1.7'/><ellipse cx='29.5' cy='23' rx='2.5' ry='1.7'/></g><g fill='#4f302c'><ellipse cx='13.5' cy='19' rx='1.6' ry='1.95'/><ellipse cx='26.5' cy='19' rx='1.6' ry='1.95'/><path d='M17.5 21q2.5-1 5 0 0 3-2.5 3t-2.5-3Z'/></g></g><path d='M17.5 25q1.5.5 2.5-1 1 1.5 2.5 1' stroke-width='1.3' fill='none'/>"],
  ["pencil","铅笔","<g transform='rotate(41 20 20)'><path fill='#ffcf45' d='M13.5 5q0-4 4-4h5q4 0 4 4v23L20 39l-6.5-11Z'/><path fill='#ff8992' d='M13.5 8V5q0-4 4-4h5q4 0 4 4v3Z'/><path d='M16 13v12' stroke='#ffee99' stroke-width='2.5'/><rect x='12.8' y='7' width='14.4' height='4.5' rx='1' fill='#7ad7dd'/><path fill='#ffe1b7' d='M13.5 28l3-2 3.5 2 3.5-2 3 2L20 39Z'/><path fill='#47382f' d='M17.8 35h4.4L20 39Z'/><path d='M17 18v1m6-1v1m-4 2q1 1.8 2 0' fill='none'/></g><path d='M9 36h20q6 0 6-4 0-3-4-3' fill='none' stroke='#5183c3' stroke-width='2.6'/>"],
  ["leaf","小嫩芽","<path d='M20 33q2-14-7-16m8 10q1-8 8-13' stroke-width='4.5' fill='none'/><path d='M20 33q2-14-7-16m8 10q1-8 8-13' stroke='#8bbb58' stroke-width='1.9' fill='none'/><path fill='#a5e85b' d='M18 20Q3 24 3 7q17-1 15 13Z'/><path fill='#56cf80' d='M22 20Q21 4 37 3q0 18-15 17Z'/><path d='M18 20l-8-7m12 7 9-10' stroke-width='1.5' fill='none'/><path d='M25 11q1-3 5-4' stroke='#c9ff9b' stroke-width='2.3' fill='none'/><path fill='#ffae62' d='M10 26h20l-2 9q0 2-3 2H15q-3 0-3-2Z'/><rect x='8.5' y='23' width='23' height='4.5' rx='1.8' fill='#ff8660'/><path d='M16 31v1m8-1v1m-5 1q1 2 2 0' fill='none'/>"],
  ["rainbow","彩虹","<path fill='#ff7887' d='M3 25Q3 6 20 6t17 19H26q0-8-6-8t-6 8Z'/><path d='M8 25q0-13 12-13t12 13' fill='none' stroke='#ffda56' stroke-width='4.9'/><path d='M12 25q0-9 8-9t8 9' fill='none' stroke='#61c9ea' stroke-width='3.6'/><path d='M14 25q0-7.5 6-7.5t6 7.5' fill='none'/><path fill='#fffaf1' d='M6 33Q0 31 3 25q1-2 3-2 2-6 7-3 2 1 2 4 6 0 4 6-1 3-5 3ZM26 33q-6 0-5-5 0-3 4-4 0-6 5-5 3 0 4 4 6 2 3 8-1 2-5 2Z'/><path d='M6 27v1m8-1v1m-5 1q1 1.5 2 0m15-2v1m8-1v1m-5 1q1 1.5 2 0' stroke-width='1.4' fill='none'/>"],
  ["melon","西瓜","<path fill='#6ada87' d='M3 23L18 5q2-2 4 0l15 18Q33 35 20 35T3 23Z'/><path fill='#fff4b5' d='M4 22Q19 40 36 22L22 5q-2-2-4 0Z' stroke='none'/><path fill='#ff6977' d='M6 19q14 16 28 0L22 5q-2-2-4 0Z' stroke='none'/><path fill='none' d='M3 23L18 5q2-2 4 0l15 18'/><path d='M20 10v1m-4 2-1 1m9-1 1 1' stroke-width='1.9' stroke='#914136'/><g stroke='none' fill='#ffb8a2'><ellipse cx='13.9' cy='21.1' rx='2.3' ry='1.4'/><ellipse cx='26.099999999999998' cy='21.1' rx='2.3' ry='1.4'/></g><g fill='#51332e' stroke='none'><ellipse cx='15.6' cy='19' rx='1.3' ry='1.55'/><ellipse cx='24.4' cy='19' rx='1.3' ry='1.55'/></g><path d='M18 20.2q2 3 4 0' stroke='#51332e' stroke-width='1.45' fill='none'/>"],
  ["music","音符","<path d='M10 26V11q0-2 2-2l21-5q2 0 2 2v19q0 5-7 6-6 1-6-4 0-6 9-6v-9l-17 4v14q0 5-7 6-6 1-5-5 1-5 8-5Z' fill='#a88aff'/><path d='M12 12L32 7' stroke='#eddaff' stroke-width='1.8'/><ellipse fill='#64dbed' cx='7.8' cy='31' rx='5.8' ry='4.5' transform='rotate(-24 7.8 31)'/><ellipse fill='#ff87b5' cx='28.6' cy='26' rx='6.3' ry='4.7' transform='rotate(-24 28.6 26)'/><path fill='#ffdf49' stroke-width='1.25' d='M6 3l1 3 3 1-3 1-1 3-1-3-3-1 3-1Zm14 14 1 3 3 1-3 1-1 3-1-3-3-1 3-1Z'/><path d='M5 31l2-1m19-4 2-1' stroke='white' stroke-width='1.7'/>"],
  ["avocado","牛油果","<g transform='rotate(11 20 20)'><path d='M20 2.8C28.5 2.8 28.8 11.5 32.2 18.6C37 29.1 29.8 37 20 37C10 37 3.3 29 7.8 18.6C11 11.5 11.7 2.8 20 2.8Z' fill='#589C57'/><path d='M20 5.2C26.8 5.2 26.7 12 30.1 19.8C33.8 28 28 34 20 34C11.8 34 6.4 28 9.9 19.8C13.5 12 13.2 5.2 20 5.2Z' fill='#D7ED72' stroke='none'/><path d='M14.5 11Q15.5 8.1 18.1 7.6' fill='none' stroke='#FFFFCE' stroke-width='2.1'/><circle cx='20' cy='26' r='6.1' fill='#B86C40' stroke='#6F442B'/><path d='M16.7 25Q17.1 23.3 19 23' fill='none' stroke='#FFBF7D' stroke-width='1.9'/><g transform='translate(20 15.5) scale(0.95)'><ellipse cx='-7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='-5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><ellipse cx='5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><path d='M-1.8 1.2Q0 4 1.8 1.2' fill='none' stroke='#472E32' stroke-width='1.5'/></g></g>"],
  ["star","许愿星","<path d='M17 5Q20 .2 23 5L27 12L35 13.7Q39.3 14.7 36.2 18.6L30.8 24.8L31.5 32.4Q31.8 37.1 27.6 35.5L20 32.3L12.4 35.5Q8.2 37.1 8.5 32.4L9.2 24.8L3.8 18.6Q.7 14.7 5 13.7L13 12Z' fill='#FFDA49'/><path d='M35.5 16.6L29 23.2L29.9 32Q30 34.9 27.7 33.9L20 30.7L12.2 34Q10 35 10 32.2L20 28.2L26.7 30.9L26.3 22.7Z' fill='#FFAA37' stroke='none'/><path d='M16.5 12.9L19.7 6.9M8.4 16.5L11 15.9' fill='none' stroke='#FFF9BA' stroke-width='2.4'/><g transform='translate(20 20) scale(1.08)'><ellipse cx='-7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='-5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><ellipse cx='5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><path d='M-1.8 1.2Q0 4 1.8 1.2' fill='none' stroke='#472E32' stroke-width='1.5'/></g>"],
  ["penguin","小企鹅","<path d='M12 14Q3.2 18.5 3.1 25Q3.2 28.6 9 25L31 25Q36.8 28.6 36.9 25Q36.8 18.5 28 14Z' fill='#46609A'/><path d='M20 3C9 3 7.4 11 7.4 21C7.4 30.3 10.5 34.3 20 34.3C29.5 34.3 32.6 30 32.6 21C32.6 11 31 3 20 3Z' fill='#5368A7'/><path d='M20 12C15 6.1 10 10.6 10 15.8C10 19.4 9.9 20.8 9.9 23C9.9 29.6 13.6 32.5 20 32.5C26.4 32.5 30.1 29.6 30.1 23C30.1 20.8 30 19.4 30 15.8C30 10.6 25 6.1 20 12Z' fill='#FFFCF3' stroke='none'/><circle cx='14.6' cy='16' r='1.5' fill='#472E32' stroke='none'/><circle cx='25.4' cy='16' r='1.5' fill='#472E32' stroke='none'/><ellipse cx='13.2' cy='19' rx='1.9' ry='1.25' fill='#FF9A83' stroke='none'/><ellipse cx='26.8' cy='19' rx='1.9' ry='1.25' fill='#FF9A83' stroke='none'/><path d='M17.5 18.5Q20 15.8 22.5 18.5L20 20.5Z' fill='#FFAF32' stroke-width='1.2'/><path d='M10 35Q10.6 31.7 14.4 31.7Q18.2 31.7 18.2 35Q14 37.6 10 35ZM30 35Q29.4 31.7 25.6 31.7Q21.8 31.7 21.8 35Q26 37.6 30 35Z' fill='#FFB334'/><path d='M15 7.1L17.8 6.4' fill='none' stroke='#A2BFFB' stroke-width='1.8'/>"],
  ["ramen","拉面碗","<path d='M19 19L30 3.3M23 19L36.7 5.6' fill='none' stroke='#654036' stroke-width='3.2'/><path d='M19 19L30 3.3M23 19L36.7 5.6' fill='none' stroke='#F9B861' stroke-width='1.2'/><rect x='13' y='31.1' width='14' height='5' rx='2' fill='#EF6551'/><path d='M3 18.5C3 26.4 10 33.3 20 33.3S37 26.4 37 18.5Z' fill='#FF8B79'/><path d='M3 18C3 12.2 37 12.2 37 18C37 23.8 3 23.8 3 18Z' fill='#FFC454'/><path d='M6.4 18.7C4 11.5 10.5 6.8 15.3 9Q21 11.5 18.8 19Z' fill='#FFFBE7'/><circle cx='12.6' cy='14.9' r='3.3' fill='#FFAD2F' stroke='none'/><path d='M16 19Q18.5 13 22 16.6T28 16.6T34 18' fill='none' stroke='#9A5A24' stroke-width='3.9'/><path d='M16 19Q18.5 13 22 16.6T28 16.6T34 18' fill='none' stroke='#FFE66E' stroke-width='1.9'/><path d='M22 11L27 10L27.8 13.4L23 14.7ZM29.3 14L32 12.6L34 16L30.8 17.6Z' fill='#5AAB56' stroke='none'/><path d='M3 18.3Q20 22.2 37 18.3L36.5 21Q20 25 3.5 21Z' fill='#FFF1DB' stroke-width='1.3'/><g transform='translate(20 26.8) scale(0.83)'><ellipse cx='-7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='-5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><ellipse cx='5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><path d='M-1.8 1.2Q0 4 1.8 1.2' fill='none' stroke='#472E32' stroke-width='1.5'/></g>"],
  ["dumbbell","小哑铃","<g transform='rotate(-29 20 20)'><rect x='0.6' y='17.1' width='38.8' height='5.8' rx='2.8' fill='#AFC5E8'/><path d='M14 19L26 19' fill='none' stroke='#FCFDFF' stroke-width='1.5'/><rect x='3.2' y='11.2' width='6.2' height='17.6' rx='2.6' fill='#6A71D2'/><rect x='30.6' y='11.2' width='6.2' height='17.6' rx='2.6' fill='#6A71D2'/><rect x='7.4' y='8' width='6.8' height='24' rx='3.2' fill='#8DC8FF'/><rect x='25.8' y='8' width='6.8' height='24' rx='3.2' fill='#8DC8FF'/><path d='M10.3 12L10.3 15.7M28.7 12L28.7 15.7' fill='none' stroke='#E9FAFF' stroke-width='2.2'/><path d='M10.5 24.5L10.5 28M29 24.5L29 28' fill='none' stroke='#5795EF' stroke-width='2.7'/></g>"],
  ["fox","小狐狸","<path d='M6 17Q2.4 10 4.2 4.8Q12.1 5 15.1 10.4Q20 8.7 24.9 10.4Q27.9 5 35.8 4.8Q37.6 10 34 17L37 24.4Q31.6 33.7 20 35.1Q8.4 33.7 3 24.4Z' fill='#FF9544'/><path d='M7 8.3L8.1 15L12.7 11.9ZM33 8.3L31.9 15L27.3 11.9Z' fill='#A64938' stroke='none'/><path d='M4.4 24.4Q12 20.2 20 26Q28 20.2 35.6 24.4Q28.5 33.3 20 33.9Q11.5 33.3 4.4 24.4Z' fill='#FFF5D6' stroke='none'/><ellipse cx='14.6' cy='20.8' rx='1.45' ry='1.9' fill='undefined' stroke='none'/><ellipse cx='25.4' cy='20.8' rx='1.45' ry='1.9' fill='undefined' stroke='none'/><ellipse cx='10.8' cy='24.7' rx='2.15' ry='1.3' fill='#FC9177' stroke='none'/><ellipse cx='29.2' cy='24.7' rx='2.15' ry='1.3' fill='#FC9177' stroke='none'/><path d='M16.8 25.2Q20 23.6 23.2 25.2Q22.6 28 20 28.4Q17.4 28 16.8 25.2Z' fill='#472E32' stroke='none'/><path d='M14.9 15Q16.4 13.4 19 13.4' fill='none' stroke='#FFE7AB' stroke-width='2'/>"],
  ["mushroom","小蘑菇","<path d='M12.8 17L10 29Q8.5 36.1 20 36.1Q31.5 36.1 30 29L27.2 17Z' fill='#FFF3CB'/><path d='M12 24L13 19H27L28 24Q20 25.6 12 24Z' fill='#FFDE91' stroke='none'/><path d='M20 3.3C11.3 3.3 3.2 12.7 3.2 19Q3.2 24 11.7 22Q20 20 28.3 22Q36.8 24 36.8 19C36.8 12.7 28.7 3.3 20 3.3Z' fill='#FF6054'/><circle cx='20' cy='10.3' r='4.2' fill='#FFFBE8' stroke='none'/><circle cx='9.8' cy='16.7' r='2.8' fill='#FFFBE8' stroke='none'/><circle cx='30.2' cy='16.7' r='2.8' fill='#FFFBE8' stroke='none'/><g transform='translate(20 28) scale(0.9)'><ellipse cx='-7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='-5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><ellipse cx='5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><path d='M-1.8 1.2Q0 4 1.8 1.2' fill='none' stroke='#472E32' stroke-width='1.5'/></g>"],
  ["donut","甜甜圈","<path d='M20 3.3A16.7 16.7 0 1 0 20 36.7A16.7 16.7 0 1 0 20 3.3ZM20 14.3A5.7 5.7 0 1 1 20 25.7A5.7 5.7 0 1 1 20 14.3Z' fill='#FFBE61' fill-rule='evenodd'/><path d='M4 19C4 10.6 10.6 3.3 20 3.3C29.6 3.3 36.5 10 36.5 18.6Q36.1 23 33.2 22.2Q30 21.6 29.8 25Q29.2 31.7 24.4 29.7Q21.7 28.3 20 30.5Q16.2 35.6 12.6 29.6Q11.4 26.7 9 27C5.4 27.3 4 23 4 19ZM20 13.7A5.9 5.9 0 1 1 20 25.5A5.9 5.9 0 1 1 20 13.7Z' fill='#FF89B7' fill-rule='evenodd' stroke-width='1.4'/><path d='M11.8 11.4L14.5 9.9M29.4 19L32.3 17M10.4 22.1L12.4 24.4' fill='none' stroke='#FFF9DA' stroke-width='2.2'/><path d='M21 7.1L22.5 9.8M8 17.7L10.5 16' fill='none' stroke='#43ACBF' stroke-width='2.3'/><path d='M27.2 10L29.2 12.1M25.9 25.8L27 23.5M15.9 28.6L18.2 28.1' fill='none' stroke='#FFF065' stroke-width='2.2'/>"],
  ["gamepad","游戏手柄","<rect x='8' y='7.8' width='8' height='5.2' rx='1.8' fill='#6674BD'/><rect x='24' y='7.8' width='8' height='5.2' rx='1.8' fill='#6674BD'/><path d='M11.4 10C6 10 4.6 14.6 3.2 24C2.2 31.4 6 34.4 10.8 30.4L15.1 26.1H24.9L29.2 30.4C34 34.4 37.8 31.4 36.8 24C35.4 14.6 34 10 28.6 10Z' fill='#6EDDD2'/><path d='M6.2 23L7.1 18.6M10.4 12.8L16 12.8' fill='none' stroke='#C8FFF2' stroke-width='1.9'/><path d='M9.2 19.3H15.6M12.4 16.1V22.5' fill='none' stroke='#472E32' stroke-width='3'/><circle cx='26.5' cy='20.8' r='2.2' fill='#FF669B' stroke='#472E32'/><circle cx='31' cy='16.7' r='2.2' fill='#FFCB39' stroke='#472E32'/><path d='M19 22H21.2' fill='none' stroke='#4E6F8A' stroke-width='1.6'/>"],
  ["sailboat","小帆船","<path d='M19.3 3L29.1 6.1L19.3 9Z' fill='#FF6456'/><path d='M19.3 3V26' fill='none' stroke='#6E4735' stroke-width='2.1'/><path d='M16.6 8.3L4.7 22.3H16.6Z' fill='#FFF5C5'/><path d='M22 9.1V22.3H34Q32 14 22 9.1Z' fill='#FF8A58'/><path d='M23 12.7L28 19.2H23Z' fill='#FFC474' stroke='none'/><path d='M3.5 25H36.5L29 33.6H10.2Z' fill='#78B9FF'/><path d='M9.2 27.8H26.4' fill='none' stroke='#EAF8FF' stroke-width='1.7'/><path d='M3.8 34Q7.9 30.5 11.8 34Q15.7 37.5 20 34Q24.3 30.5 28.2 34Q32 37.5 36.5 34' fill='#49CFCF' stroke='#438FB6' stroke-width='3'/><path d='M3.8 34Q7.9 30.5 11.8 34Q15.7 37.5 20 34Q24.3 30.5 28.2 34Q32 37.5 36.5 34' fill='none' stroke='#B1FFED' stroke-width='1.8'/>"],
  ["carrot","胡萝卜","<path d='M23 16Q16.8 3.3 22 3Q25.3 2.1 25.5 9Q28.9 1 32.2 4.1Q34.4 6.6 29.9 10.9Q37 8.2 37 13.5Q36.3 18.1 24 17Z' fill='#80CD55'/><path d='M4.3 34.8C1.5 32.5 9.9 15.8 15.1 11.7Q20.1 7.7 26.3 13.6Q31.9 19.3 28.1 24.5C24.1 29.7 7.5 37.4 4.3 34.8Z' fill='#FF9238'/><path d='M12.5 17.8L15.5 14.3L17.1 13.4' fill='none' stroke='#FFE39B' stroke-width='2.15'/><path d='M8.4 25.5L10.6 27.7M14.6 32L13.4 30.3' fill='none' stroke='#B85A32' stroke-width='1.7'/><g transform='rotate(26 19.4 21)'><g transform='translate(19.4 21) scale(0.92)'><ellipse cx='-7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='-5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><ellipse cx='5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><path d='M-1.8 1.2Q0 4 1.8 1.2' fill='none' stroke='#472E32' stroke-width='1.5'/></g></g>"],
  ["heart","飞行爱心","<path d='M13.8 18C8.9 17.7 5.4 12.2 2.7 12.5Q.2 17.7 5.7 21.2Q3.2 25.8 9 26.5Q8.8 30.5 17.8 29.6Z' fill='#F7FDFF'/><path d='M26.2 18C31.1 17.7 34.6 12.2 37.3 12.5Q39.8 17.7 34.3 21.2Q36.8 25.8 31 26.5Q31.2 30.5 22.2 29.6Z' fill='#F7FDFF'/><path d='M6.1 21.3L9.6 22.5M33.9 21.3L30.4 22.5' fill='none' stroke='#7CB6D7' stroke-width='1.7'/><path d='M20 34C15.5 31.5 7.3 24 7.3 16.1C7.3 8.6 15 6.5 20 12.3C25 6.5 32.7 8.6 32.7 16.1C32.7 24 24.5 31.5 20 34Z' fill='#FF729D'/><path d='M10.7 16Q10.9 12.9 14 12.1' fill='none' stroke='#FFF1EE' stroke-width='2.2'/><path d='M20.3 30.7L23.5 28' fill='none' stroke='#EB467B' stroke-width='2.6'/><g transform='translate(20 20.4) scale(0.95)'><ellipse cx='-7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='7' cy='2' rx='2' ry='1.3' fill='#FF967F' stroke='none'/><ellipse cx='-5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><ellipse cx='5' cy='0' rx='1.25' ry='1.6' fill='#472E32' stroke='none'/><path d='M-1.8 1.2Q0 4 1.8 1.2' fill='none' stroke='#472E32' stroke-width='1.5'/></g>"]
];

// Illustrations are local to the plugin. Only the stable key and placements are saved.
const MAGNET_NAMES_EN = {
  english:"English",vocab:"Vocabulary",listening:"Listening",speaking:"Speaking",course:"Class",
  focus:"Focus",code:"Coding",review:"Review",draw:"Drawing",diary:"Journaling",gym:"Workout",
  run:"Running",cycling:"Cycling",swim:"Swimming",yoga:"Yoga",meditate:"Meditation",steps:"Walking",
  sleep:"Early bedtime",tooth:"Brush teeth",weight:"Weigh in",alarm:"Wake up early",clean:"Cleaning",
  skincare:"Skincare",medicine:"Take medicine",savings:"Save money",budget:"Track expenses",
  phone:"Less screen time",cook:"Cooking",guitar:"Guitar",piano:"Piano",book:"Reading",
  moon:"Crescent moon",water:"Water drop",cat:"Ginger cat",strawberry:"Strawberry",cactus:"Cactus",
  rocket:"Rocket",toast:"Buttered toast",flower:"Daisy",whale:"Blue whale",camera:"Instant camera",
  cherry:"Cherries",shoe:"Running shoe",sun:"Sun",bunny:"Bunny",peach:"Peach",cup:"Hot chocolate",
  planet:"Saturn",bear:"Bear",pencil:"Pencil",leaf:"Sprout",rainbow:"Rainbow",melon:"Watermelon",
  music:"Music",avocado:"Avocado",star:"Wishing star",penguin:"Penguin",ramen:"Ramen",dumbbell:"Dumbbell",
  fox:"Fox",mushroom:"Mushroom",donut:"Donut",gamepad:"Gamepad",sailboat:"Sailboat",carrot:"Carrot",heart:"Flying heart"
};
const MAGNET_GROUPS = [
  ["常用","english vocab book focus gym run water alarm sleep diary review meditate clean budget","Popular"],
  ["学习","english vocab listening speaking course book pencil review focus code diary rocket","Study"],
  ["运动","gym dumbbell run shoe steps cycling swim yoga meditate weight","Fitness"],
  ["生活","alarm sleep water tooth skincare medicine clean savings budget phone cook diary heart sun moon leaf","Daily"],
  ["兴趣","piano guitar music camera draw gamepad flower cactus sailboat planet rainbow star","Hobbies"],
  ["趣味","cat bunny bear penguin fox whale strawberry cherry peach avocado melon carrot mushroom toast cup ramen donut","Fun"]
].map(([label,ids,en])=>[label,ids.split(" "),en]);

// Specific activities take priority over broad terms such as 学习 and 运动.
const MAGNET_MATCHES = [
  ["vocab",/背词|单词|词汇|词卡|词根|词组|vocab|anki|flashcard|memorize words/i],
  ["listening",/听力|听写|磨耳朵|精听|泛听|听英语|听英文|listen(?:ing)?/i],
  ["speaking",/口语|发音|跟读|朗读|演讲|speak(?:ing)?|pronunciation|shadowing/i],
  ["english",/英语|英文|外语|雅思|托福|四六级|多邻国|english|ielts|toefl|duolingo/i],
  ["code",/编程|代码|刷题|算法|程序设计|前端|写程序|coding|\bcode\b|programming|leetcode|python/i],
  ["focus",/专注|番茄|深度工作|自习|pomodoro|focus|deep work/i],
  ["course",/上课|听课|课程|网课|考研|备考|大学|course|class|lessons?/i],
  ["review",/复习|温习|复练|错题|计划表|清单|review/i],
  ["draw",/绘画|画画|素描|速写|插画|水彩|美术|画图|\bdraw|sketch|paint/i],
  ["diary",/日记|日誌|日志|手账|手帐|周记|journal|diary/i],
  ["piano",/钢琴|弹琴|练琴|键盘乐|piano/i],["guitar",/吉他|尤克里里|guitar/i],
  ["music",/琴|乐器|唱歌|音乐|听歌|声乐|music/i],["camera",/摄影|拍照|拍摄|相机|photo|camera/i],
  ["water",/喝水|饮水|补水|\bwater\b(?! (?:the )?plants?)|hydrat/i],["tooth",/刷牙|牙线|口腔|洁牙|teeth|dental/i],
  ["skincare",/护肤|防晒|面膜|洗脸|保湿|skincare/i],["medicine",/吃药|服药|用药|维生素|补剂|medicine|vitamin/i],
  ["phone",/手机|屏幕时间|短视频|社交媒体|断网|phone|screen time|social media/i],
  ["cycling",/骑行|骑车|单车|自行车|cycl(?:e|ing)|bik(?:e|ing)/i],["swim",/游泳|泳池|游水|swim/i],
  ["yoga",/瑜伽|拉伸|普拉提|柔韧|yoga|stretch|pilates/i],["meditate",/冥想|静坐|正念|呼吸|禅修|meditat|mindful/i],
  ["steps",/步数|走路|散步|步行|徒步|万步|walk|steps|hik(?:e|ing)/i],["run",/跑步|慢跑|长跑|晨跑|夜跑|跑量|马拉松|\brun(?:s|ning)?\b|jog/i],
  ["shoe",/跑|运动鞋|跳绳|有氧|球类|打球|跳舞|danc(?:e|ing)|cardio|jump rope/i],
  ["weight",/称重|体重|称体重|减肥|减重|减脂|weigh in|weight(?! ?lifting|s)/i],
  ["dumbbell",/哑铃|举铁|力量|增肌|卧推|深蹲|俯卧撑|撸铁|strength|dumbbell|weight ?lifting|lift weights|push[- ]?up|squat/i],
  ["gym",/健身|壶铃|训练|锻炼|运动|gym|fitness|workout|exercise|training|work out/i],
  ["clean",/清洁|扫地|家务|打扫|整理|收纳|拖地|清理|clean/i],
  ["budget",/记账|账本|记帐|支出|理财|预算|budget|expenses|spending/i],["savings",/存钱|储蓄|攒钱|省钱|saving|save money/i],
  ["cook",/做饭|下厨|烹饪|煮饭|做菜|烘焙|cook|bak(?:e|ing)/i],
  ["cup",/咖啡|喝茶|coffee|\btea\b/i],["toast",/早餐|早饭|breakfast/i],["avocado",/饮食|轻食|膳食|蔬菜|diet|vegetables/i],
  ["strawberry",/水果|草莓|fruit|strawberr/i],["cat",/猫|宠物|\bcat\b|\bpet\b/i],["flower",/花|园艺|flower|garden/i],["leaf",/植物|浇水|plant/i],
  ["sleep",/早睡|睡觉|睡眠|午睡|熬夜|入睡|就寝|sleep|bedtime/i],["alarm",/早起|晨起|起床|按时起|闹钟|wake up|get up|rise early/i],
  ["book",/读|看书|阅读|学习|背诵|\bread|study|book/i],["pencil",/写|练字|字帖|书法|笔记|创作|writ|calligraphy/i],
  ["moon",/晚间|复盘|夜间|睡前|evening/i],["sun",/晒太阳|日光|晨间|morning/i],
  ["rocket",/工作|项目|目标|\bwork\b|project|goal/i],["heart",/家人|感恩|健康|陪伴|爱心|family|gratitude|health/i],["gamepad",/游戏|电玩|gaming|video game/i],["planet",/探索|科学|天文|science|astronomy/i]
];
const MAGNET_GENERAL = "star review sun heart rocket leaf pencil focus rainbow planet moon diary".split(" ");
const MAGNET_PACKS = [
  ["","经典","Classic"],["porcelain:","青花","Porcelain"],["stamp:","邮票","Postage"]
];
const MAGNET_CACHE = new Map();
const MAGNET_PNG = "data:image/png;base64,";

function magnetArtwork(prefix,art) {
  if (prefix === "porcelain:") {
    const blue = art.replace(/#[\da-f]{6}/gi,hex => {
      const rgb=parseInt(hex.slice(1),16);
      const light=(rgb>>16)*.3+((rgb>>8)&255)*.55+(rgb&255)*.15;
      return light<85 ? "#142d59" : light<135 ? "#245294" : light<168 ? "#4684c5" :
        light<201 ? "#84b8e4" : light<230 ? "#c3e6fa" : "#fffef9";
    });
    return '<circle cx="20" cy="20" r="18.7" fill="#fffef6" stroke="#2c5890"/>'+
      '<circle cx="20" cy="20" r="16.3" stroke="#749bd1" stroke-dasharray="1 3" stroke-width="1.2"/>'+
      '<g transform="translate(4.8 4.8) scale(.76)" stroke="#254475">'+blue+'</g>';
  }
  if (prefix === "stamp:") {
    return '<rect x="2" y="2" width="36" height="36" fill="#fff3d6" stroke="#fff7df" stroke-dasharray="2.2 1.8" stroke-width="4" stroke-linecap="butt"/>'+
      '<rect x="4" y="4" width="32" height="32" rx=".8" fill="#ffdda3" stroke="#bc553e" stroke-width="1.4"/>'+
      '<g transform="translate(4.7 4.7) scale(.765)">'+art+'</g>';
  }
  return art;
}

// User art is always a 96 × 96 PNG produced locally. Never interpret a file
// name, arbitrary URL, or user-supplied SVG as a background image.
function customMagnet(key) {
  if (key.length>56000 || !key.startsWith(MAGNET_PNG+"iVBORw0KGgoAAAANSUhEUgAAAGAAAABg")) return false;
  const payload=key.slice(MAGNET_PNG.length);
  return payload.length%4===0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload) &&
    atob(payload.slice(-16)).endsWith("IEND\xaeB\x60\x82");
}

function magnetInfo(key) {
  if (typeof key!=="string") return null;
  if (key.startsWith(MAGNET_PNG)) return customMagnet(key) ? {
    get name() { return t("自定义贴纸","Custom sticker"); },url:'url("'+key+'")',custom:true
  } : null;
  if (key.length>64) return null;
  if (MAGNET_CACHE.has(key)) return MAGNET_CACHE.get(key);
  const match = key.match(/^(?:(porcelain:|stamp:))?([a-z]+)(?:\.([1-9]\d{0,5}))?$/);
  if (!match) return null;
  const [,prefix="",slug,edition] = match;
  const art = MAGNET_ART.find(a => a[0]===slug);
  if (!art) return null;
  // The white enamel rim is part of the artwork, so it follows the silhouette
  // even when the tile is desaturated or displayed against a dark theme.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-1 -1 42 42" width="84" height="84">
    <defs><filter id="rim" x="-25%" y="-25%" width="150%" height="150%">
      <feMorphology in="SourceAlpha" operator="dilate" radius="1.45" result="edge"/>
      <feFlood flood-color="#fffdfa"/><feComposite in2="edge" operator="in"/>
      <feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter></defs>
    <g filter="url(#rim)" fill="none" stroke="#624238" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">${magnetArtwork(prefix,art[2])}</g>
  </svg>`;
  const info = {
    get name() { return t(art[1],MAGNET_NAMES_EN[slug])+(edition ? " "+edition : ""); },
    url:'url("data:image/svg+xml,'+encodeURIComponent(svg)+'")',prefix,slug,edition
  };
  if (!edition) MAGNET_CACHE.set(key,info);
  return info;
}
function magnetChoices(used) {
  // Keep each animal/object available in a distinct numbered colourway even
  // in vaults with more goals than original designs.
  return MAGNET_ART.map(([id]) => {
    let key = id;
    for (let i=2; used.has(key); i++) key = id+"."+i;
    return key;
  });
}
function chooseMagnet(name,used) {
  const preferred = MAGNET_MATCHES.find(([,test]) => test.test(name))?.[0];
  if (preferred) {
    // A second English goal can still use its own numbered English magnet.
    let key=preferred;
    for (let n=2;used.has(key);n++) key=preferred+"."+n;
    return key;
  }
  const unused=MAGNET_GENERAL.find(key=>!used.has(key));
  if (unused) return unused;
  const choices=magnetChoices(used);
  const edition = key => Number(key.split(".")[1] || 1);
  return choices.reduce((best,key) => edition(key)<edition(best) ? key : best);
}
function assignMagnets(goals) {
  const used = new Set();
  const missing = [];
  for (const goal of goals) {
    const key = goal.magnet;
    if (magnetInfo(key) && !used.has(key)) used.add(key);
    else missing.push(goal);
  }
  // Give named habits first pick when opening an older vault.
  const matched = g => MAGNET_MATCHES.some(([,test]) => test.test(g.name));
  missing.sort((a,b) => Number(matched(b))-Number(matched(a)));
  for (const goal of missing) {
    goal.magnet = chooseMagnet(goal.name,used);
    used.add(goal.magnet);
  }
}
const MAGNET_FINISHES = [
  {key:"plain",at:1,zh:"普通",en:"Classic"},
  {key:"gloss",at:7,zh:"亮面",en:"Gloss"},
  {key:"silver",at:30,zh:"银边",en:"Silver"},
  {key:"gold",at:90,zh:"金边",en:"Gold"},
  {key:"platinum",at:180,zh:"铂金",en:"Platinum"},
  {key:"diamond",at:270,zh:"钻石",en:"Diamond"},
  {key:"anniversary",at:365,zh:"纪念款",en:"Anniversary"}
];
const finishLabel = finish => t(finish.zh,finish.en);
const checkinCount = (goal,today=checkinToday()) => new Set(goal.checks.filter(date=>date<=today)).size;
function unlockedAt(goal) {
  // Older versions stored Gold as 100. Keep it even after check-ins were removed.
  if (goal.unlocked===100) return 90;
  return MAGNET_FINISHES.some(f=>f.at===goal.unlocked) ? goal.unlocked : 0;
}
function rememberFinishes(goal) {
  // Preserve pinned tiers when loading an earlier collection.
  if (goal.finish==="rose") goal.finish="platinum";
  if (goal.finish==="black") goal.finish="diamond";
  // Earn each finish once per goal. Undoing or moving a check-in can change the
  // live count but never takes a collected finish away.
  const count = Math.max(unlockedAt(goal),checkinCount(goal));
  const earned = MAGNET_FINISHES.filter(f=>f.at<=count).at(-1);
  if (earned) goal.unlocked = earned.at;
}
function visibleFinish(goal) {
  const at=unlockedAt(goal);
  return MAGNET_FINISHES.find(f=>f.key===goal.finish && f.at<=at) ||
    MAGNET_FINISHES.find(f=>f.at===at) || MAGNET_FINISHES[0];
}
function goalMagnet(parent,goal) {
  return magnetIcon(parent,goal.magnet,visibleFinish(goal).key);
}

function magnetIcon(parent,key,finish="plain") {
  const info = magnetInfo(key);
  const el = parent.createSpan({cls:"sj-m-art",attr:{"aria-hidden":"true"}});
  el.dataset.finish=finish;
  if (finish==="plain") el.style.backgroundImage = info.url;
  else {
    // Mask the finish to the artwork, including transparent user uploads.
    el.style.setProperty("--m-image",info.url);
    el.createSpan({cls:"sj-m-inlay"});
    if (finish==="diamond" || finish==="anniversary") el.createSpan({cls:"sj-m-spark"});
  }
  if (info.edition) {
    el.dataset.edition = info.edition;
    el.style.setProperty("--m-hue",(Number(info.edition)-1)*137.5+"deg");
  }
  return el;
}

// Check raster signatures and dimensions before decoding a compressed image.
// Canvas exports one downsampled frame, stripping the original filename and metadata.
function stickerRaster(buffer) {
  if (buffer.byteLength<30) return null;
  const data=new DataView(buffer);
  const byte=i=>data.getUint8(i);
  const word=i=>data.getUint16(i);
  const tag=i=>data.getUint32(i);
  if (tag(0)===0x89504e47 && tag(4)===0x0d0a1a0a && tag(12)===0x49484452)
    return ["image/png",tag(16),tag(20)];
  if (word(0)===0xffd8) {
    let p=2;
    while (p+9<=data.byteLength && byte(p)===255) {
      if (byte(p+1)===255) { p++; continue; }
      const marker=byte(p+1), length=word(p+2);
      if (length<2 || p+length+2>data.byteLength) break;
      if ([0xc0,0xc1,0xc2].includes(marker) && length>=8) return ["image/jpeg",word(p+7),word(p+5)];
      p+=length+2;
    }
  }
  if (tag(0)===0x52494646 && tag(8)===0x57454250) {
    // WebP extended, lossless, and lossy frame headers.
    const kind=tag(12);
    if (kind===0x56503858) {
      const size=i=>data.getUint16(i,true)+(byte(i+2)<<16)+1;
      return ["image/webp",size(24),size(27)];
    }
    if (kind===0x5650384c && byte(20)===0x2f) {
      const bits=data.getUint32(21,true);
      return ["image/webp",(bits&16383)+1,((bits>>>14)&16383)+1];
    }
    if (kind===0x56503820) return ["image/webp",data.getUint16(26,true)&16383,data.getUint16(28,true)&16383];
  }
  return null;
}

async function stickerFromFile(file,doc) {
  const invalid=t("请选择有效的 PNG、JPEG 或 WebP 图片。","Choose a valid PNG, JPEG or WebP image.");
  const large=t("请选择不超过 8 MB、1600 万像素的图片。","Choose an image up to 8 MB and 16 megapixels.");
  if (file.size>8*1024*1024) throw Error(large);
  const buffer=await file.arrayBuffer();
  const [type,width,height]=stickerRaster(buffer) || [];
  if (!type || !width || !height) throw Error(invalid);
  if (width*height>16000000 || Math.max(width,height)>8192) throw Error(large);
  const win=doc.defaultView;
  const image=await win.createImageBitmap(new win.Blob([buffer],{type})).catch(()=>null);
  if (!image) throw Error(invalid);
  try {
    const canvas=doc.createElement("canvas");
    canvas.width=canvas.height=96;
    const ctx=canvas.getContext("2d");
    if (!ctx) throw Error(invalid);
    ctx.imageSmoothingQuality="high";
    const scale=92/Math.max(image.width,image.height);
    const w=image.width*scale,h=image.height*scale;
    ctx.roundRect((96-w)/2,(96-h)/2,w,h,Math.min(w,h)*.19);
    ctx.clip();
    ctx.drawImage(image,(96-w)/2,(96-h)/2,w,h);
    const pixels=ctx.getImageData(0,0,96,96).data;
    if (!pixels.some((value,i)=>i%4===3 && value>8))
      throw Error(t("图片完全透明，请换一张。","The image is transparent. Choose another image."));
    const key=canvas.toDataURL("image/png");
    if (!customMagnet(key)) throw Error(invalid);
    return key;
  } finally { image.close(); }
}

function magnetPicker(form,name,goals,goal) {
  const used = new Set(goals.filter(g=>g.id!==goal?.id).map(g=>g.magnet));
  let picked = goal?.magnet;
  let prefix = magnetInfo(picked)?.prefix || "";
  let upload = magnetInfo(picked)?.custom ? picked : "";
  let loading = false;
  const packUsed = () => new Set([...used]
    .filter(key=>prefix ? key.startsWith(prefix) : !key.includes(":")).map(key=>key.slice(prefix.length)));
  const selection = () => picked || prefix+chooseMagnet(name.value,packUsed());
  const panel = form.createEl("details",{cls:"sj-m-picker"});
  const header = panel.createEl("summary");
  const bar = panel.createDiv({cls:"sj-m-pack-bar"});
  const packs = bar.createDiv({cls:"sj-m-packs",attr:{role:"group","aria-label":t("贴纸主题","Sticker themes")}});
  const packButtons = MAGNET_PACKS.map(([code,zh,en]) => {
    const b = button(packs,t(zh,en),()=>{
      const current = magnetInfo(selection());
      if (code===prefix && !current.custom) return;
      prefix=code;
      if (picked && current.slug) {
        const id=prefix+current.slug;
        picked=id;
        for (let n=2;used.has(picked);n++) picked=id+"."+n;
      } else picked=null;
      draw();
    },{cls:"sj-m-pack"});
    b.prepend(magnetIcon(b,code+"star"));
    return b;
  });
  const custom = button(packs,t("使用已上传的贴纸","Use uploaded sticker"),()=>{
    picked=upload;
    panel.open=false;
    draw();
  },{cls:"sj-m-pack",iconOnly:true});
  const input = bar.createEl("input",{attr:{type:"file",hidden:"",accept:"image/png,image/jpeg,image/webp"}});
  const choose = button(bar,t("上传图片","Upload"),()=>input.click(),{cls:"sj-m-upload",icon:"upload"});
  input.onchange=async () => {
    const file=input.files?.[0];
    input.value="";
    if (!file || loading) return;
    panel.inert=loading=true;
    choose.setAttr("aria-busy","true");
    try {
      const key=await stickerFromFile(file,form.ownerDocument);
      if (!panel.isConnected) return;
      if (used.has(key)) throw Error(t("这枚贴纸已被其他目标使用。","Another goal is using this sticker."));
      picked=upload=key;
      custom.empty();
      magnetIcon(custom,key);
      panel.open=false;
      draw();
    } catch (error) {
      if (panel.isConnected) report(error);
    } finally {
      panel.inert=loading=false;
      choose.removeAttribute("aria-busy");
    }
  };
  if (upload) magnetIcon(custom,upload);
  const tabs = panel.createDiv({cls:"sj-m-tabs",attr:{role:"group","aria-label":t("贴纸分类","Sticker categories")}});
  const grid = panel.createDiv({cls:"sj-m-options"});
  const controls = panel.createDiv({cls:"sj-m-controls"});
  const search = controls.createEl("input",{attr:{type:"search",placeholder:t("搜贴纸或习惯","Find a sticker or habit"),"aria-label":t("搜索贴纸","Search stickers")}});
  let group = 0;
  const base = key => key.split(".")[0];
  const byName = () => {
    const id=magnetInfo(selection()).slug;
    group=(!picked && !name.value.trim()) ? 0 : Math.max(0,MAGNET_GROUPS.findIndex(([,keys])=>keys.includes(id)));
    search.value="";
  };
  const draw = () => {
    const current=selection();
    const info=magnetInfo(current);
    packButtons.forEach((b,i)=>b.setAttr("aria-pressed",String(!info.custom && MAGNET_PACKS[i][0]===prefix)));
    custom.hidden=!upload;
    custom.setAttr("aria-pressed",String(!!info.custom));
    header.empty();
    magnetIcon(header,current);
    header.createSpan({text:t("冰箱贴 · ","Sticker · ")+info.name});
    header.createEl("small",{text:t("换一枚","Change")});
    const q=search.value.trim().toLowerCase();
    for (let i=0;i<tabs.children.length;i++) tabs.children[i].setAttr("aria-pressed",String(!q && i===group));
    const matches = new Set(MAGNET_MATCHES.filter(([,test])=>test.test(q)).map(([key])=>key));
    const keys = q ? MAGNET_ART.filter(([key,label])=>label.includes(q)||key.includes(q)||
        MAGNET_NAMES_EN[key].toLowerCase().includes(q)||matches.has(key)).map(a=>a[0])
      : MAGNET_GROUPS[group][1];
    grid.empty();
    // Keep the selected edition visible even if the original is already taken.
    const assigned=packUsed();
    const available = new Map(magnetChoices(assigned).map(key=>[base(key),key]));
    for (const id of keys) {
      const key = info.slug===id ? current : prefix+(assigned.size>=MAGNET_ART.length ? available.get(id) : id);
      const taken=used.has(key);
      const label=magnetInfo(key).name;
      const b=button(grid,label+(taken?t("（已使用）"," (in use)"):""),()=>{
        picked=key;
        panel.open=false;
        draw();
      },{cls:"sj-m-option",iconOnly:true});
      b.dataset.key=key;
      b.disabled=taken;
      b.setAttr("aria-pressed",String(key===current));
      magnetIcon(b,key);
    }
    if (!keys.length) grid.createDiv({cls:"sj-m-no-match",text:t("没有匹配的贴纸，试试其他关键词。","No stickers found. Try a different search.")});
  };
  MAGNET_GROUPS.forEach(([zh,,en],i)=>button(tabs,t(zh,en),()=>{
    group=i;
    search.value="";
    draw();
  }));
  button(controls,t("按名称自动匹配","Match goal name"),()=>{ picked=null; panel.open=false; byName(); draw(); },{cls:"sj-m-auto"});
  name.addEventListener("input",()=>{ byName(); draw(); });
  search.oninput=draw;
  search.onkeydown=event=>{ if (event.key==="Enter") event.preventDefault(); };
  panel.ontoggle=()=>{ if (panel.open) { byName(); draw(); } };
  byName();
  draw();
  return () => {
    if (loading) throw Error(t("贴纸正在处理，请稍后保存。","Wait for the sticker to finish processing."));
    return selection();
  };
}

const HABIT_DAYS = [..."一二三四五六日"];
const habitPercent = s => s.planned ? Math.round(s.done * 100 / s.planned) + "%" : "—";
const habitMonths = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const habitMD = day => {
  const month = Number(day.slice(5,7)), date = Number(day.slice(8));
  return t(month+"月"+date+"日",habitMonths[month-1]+" "+date);
};
const habitShift = (day,n) => moment(day,dayFormat).add(n,"days").format(dayFormat);
function habitIcon(parent,name) {
  const icon = parent.createSpan({cls:"sj-icon"});
  setIcon(icon,name);
  return icon;
}
function habitButton(parent,label,icon,run,cls="",compact=false) {
  return button(parent,label,run,{cls:("sj-h-button " + cls).trim(),icon,iconOnly:compact});
}
function habitArrow(parent,label,dir,run,disabled=false) {
  const arrow = habitButton(parent,label,dir < 0 ? "chevron-left" : "chevron-right",run,"sj-h-icon",true);
  arrow.disabled = disabled;
  return arrow;
}
function habitTabs(parent,items,current,change) {
  const tabs = parent.createDiv({cls:"sj-h-tabs"});
  for (const [value,label,icon] of items) {
    const btn = habitButton(tabs,label,icon,() => change(value));
    btn.setAttr("aria-pressed",String(current === value));
  }
}
function habitFocus(container) {
  const el = container.ownerDocument.activeElement;
  if (el && container.contains(el) && el.matches(":focus-visible")) return el.getAttribute("aria-label");
}
function restoreHabitFocus(container,label) {
  if (!label) return;
  const match = [...container.querySelectorAll("[aria-label]")].find(b => b.getAttribute("aria-label") === label);
  match?.focus({preventScroll:true});
}
function habitKeyGrid(grid,items,stride,initial) {
  if (!items.length) return;
  let active = initial || items[0];
  for (const item of items) item.tabIndex = item === active ? 0 : -1;
  grid.onfocusin = event => {
    if (!items.includes(event.target)) return;
    active.tabIndex = -1;
    active = event.target;
    active.tabIndex = 0;
  };
  grid.onkeydown = event => {
    const dir = {ArrowUp:-stride,ArrowDown:stride,ArrowLeft:-1,ArrowRight:1}[event.key];
    if (!dir) return;
    event.preventDefault();
    items[items.indexOf(active)+dir]?.focus();
  };
}

// Stable scatter within a date. Measure once per calendar width, then size each
// week for its busiest day. There is no hidden overflow count or fixed row cap.
function magnetSeed(text) {
  let h=2166136261;
  for (const c of text) h=Math.imul(h^c.charCodeAt(0),16777619);
  h ^= h>>>16;
  return Math.imul(h,0x45d9f3b)>>>0;
}
const magnetClamp = x => Math.max(0,Math.min(1,x));
function magnetLayout(boards) {
  const width = boards[0]?.el.clientWidth;
  if (!width) return;
  const heights = [];
  for (const board of boards) {
    const n = board.pins.length;
    const fit = Math.max(1,Math.floor(width/(width<66 ? 19 : 22)));
    board.cols = Math.min(fit,n,n<=4 && n!==3 ? 2 : n<=9 ? 3 : Math.ceil(Math.sqrt(n*1.25)));
    board.size = Math.min(n<=2 ? 40 : n<=6 ? 35 : n<=9 ? 31 : 26, width/board.cols*.97);
    const rows = Math.ceil(n/board.cols);
    heights[board.week] = Math.max(heights[board.week]||0,width<55 ? 35 : 48,Math.ceil(rows*board.size*1.06));
  }
  for (const board of boards) {
    const {pins,cols,size,week,el,date} = board;
    const height = heights[week];
    el.style.height=height+"px";
    el.style.setProperty("--m-size",size+"px");
    const rows = Math.ceil(pins.length/cols);
    const home = pins.map(({seed},i) => {
      const row = Math.floor(i/cols);
      const count = Math.min(cols,pins.length-row*cols);
      const cx = (i%cols+.5)*width/count;
      const cy = (row+.5)*height/rows;
      const jitter = (s,space) => ((s%101)/100-.5)*Math.min(size*.55,space-size*.83);
      return [magnetClamp((cx-size/2+jitter(seed,width/count))/Math.max(1,width-size)),
        magnetClamp((cy-size/2+jitter(seed>>>8,height/rows))/Math.max(1,height-size))];
    });
    const spots = pins.map(({goal},i) => {
      const pos = goal.magnetSpots?.[date];
      return !board.filtered && Array.isArray(pos) && pos.length===2 && pos.every(v=>Number.isFinite(v)&&v>=0&&v<=1) ? pos : home[i];
    });
    // A layout saved on a wide screen can overlap after narrowing the pane.
    // Fall back to the automatic arrangement without changing saved positions.
    const collision = spots.some(([x,y],i) => spots[i]!==home[i] && spots.some(([u,v],j) =>
      i!==j && Math.hypot((x-u)*(width-size),(y-v)*(height-size)) < size*.78));
    pins.forEach((pin,i) => {
      pin.pos = collision ? home[i] : spots[i];
      positionMagnet(pin.el,pin.pos);
    });
  }
}
function positionMagnet(el,[x,y]) {
  el.style.left="calc("+x*100+"% - "+x+" * var(--m-size))";
  el.style.top="calc("+y*100+"% - "+y+" * var(--m-size))";
}

function backFile(app,path) {
  if (!path || hiddenPath(app,path) || jefInternal(path)) return null;
  const file = app.vault.getAbstractFileByPath(path);
  return file instanceof TFile ? file : null;
}

class MagnetFinishModal extends Modal {
  constructor(system,id) {
    super(system.app);
    this.system=system;
    this.id=id;
  }
  onOpen() {
    this.modalEl.addClass("sj-h-finish-modal");
    this.setTitle(t("冰箱贴外观","Sticker finishes"));
    this.render();
  }
  onClose() {
    if (this.system.finishModal===this) this.system.finishModal=null;
    this.contentEl.empty();
  }
  async choose(key) {
    if (this.busy) return;
    this.busy=true;
    try {
      await this.system.chooseFinish(this.id,key);
      this.close();
    } finally { this.busy=false; }
  }
  render() {
    const goal=this.system.goals.find(g=>g.id===this.id);
    if (!goal) return this.close();
    const root=this.contentEl;
    root.empty();
    const current=visibleFinish(goal);
    const count=checkinCount(goal);
    const at=unlockedAt(goal);
    const next=MAGNET_FINISHES.find(f=>f.at>at);
    const hero=root.createDiv({cls:"sj-h-showcase"});
    const art=hero.createSpan({cls:"sj-h-sample"});
    const info=hero.createDiv({cls:"sj-h-finish-info"});
    info.createEl("strong",{text:goal.name});
    const title=info.createDiv({cls:"sj-h-finish-title"});
    const caption=info.createDiv({cls:"sj-h-finish-caption"});
    const preview=f=>{
      if (hero.dataset.finish===f.key) return;
      hero.dataset.finish=f.key;
      art.empty();
      magnetIcon(art,goal.magnet,f.key);
      const label=finishLabel(f);
      const locked=f.at>at;
      title.setText(label+" · "+(locked?t("未解锁","Locked"):f===current?t("使用中","In use"):t("预览","Preview")));
      const target=locked ? f : next;
      const remaining=target && target.at-count;
      caption.setText(t("累计打卡 "+count+" 天","Checked in on "+reportDays(count))+" · "+(target
        ? t("再打卡 "+remaining+" 天解锁"+finishLabel(target),remaining+" more to unlock "+finishLabel(target))
        : t("已集齐全部外观","All finishes unlocked")));
    };
    preview(current);
    const choices=root.createDiv({cls:"sj-h-finishes"});
    choices.onmouseleave=()=>preview(current);
    for (const f of MAGNET_FINISHES) {
      const locked=f.at>at;
      const selected=at>0 && f===current;
      const label=finishLabel(f);
      const threshold=reportDays(f.at);
      const btn=habitButton(choices,label+" · "+threshold+(locked?t(" · 未解锁"," · Locked"):""),null,
        ()=>locked ? preview(f) : this.choose(f.key),"sj-h-finish",true);
      btn.dataset.finish=f.key;
      // Locked styles remain focusable for a full-colour preview, without a write.
      if (locked) btn.setAttr("aria-disabled","true");
      btn.onmouseenter=()=>preview(f);
      btn.onfocus=()=>{ if (btn.matches(":focus-visible")) preview(f); };
      btn.onblur=()=>preview(current);
      btn.setAttr("aria-pressed",String(selected));
      magnetIcon(btn,goal.magnet,f.key);
      btn.createSpan({text:label});
      const sub=btn.createSpan({cls:"sj-h-threshold"});
      if (locked || selected) habitIcon(sub,locked?"lock":"check");
      sub.createSpan({text:threshold});
    }
    const auto=habitButton(root,t("自动使用最新解锁的外观","Use the latest unlocked finish"),goal.finish?"circle":"circle-check",
      ()=>this.choose("auto"),"sj-h-auto");
    auto.setAttr("aria-pressed",String(!goal.finish));
    auto.disabled=!goal.finish;
  }
}

class StickerFilePicker extends FuzzySuggestModal {
  constructor(editor,photo) {
    super(editor.app);
    this.editor = editor;
    this.photo = photo;
    this.setPlaceholder(photo ? t("搜索库内图片","Find a vault image") : t("搜索要关联的笔记","Find a note to link"));
  }
  getItems() {
    const {vault} = this.app;
    const files = this.photo ? vault.getFiles().filter(f => backImagePattern.test(f.path)) : vault.getMarkdownFiles();
    return files.filter(f => !hiddenPath(this.app,f.path) && !jefInternal(f.path));
  }
  getItemText(file) { return file.path; }
  onChooseItem(file) {
    const editor = this.editor;
    if (editor.closed || editor.busy || !backFile(this.app,file.path)) return;
    if (this.photo) {
      if (!editor.images.some(i => i.path === file.path)) editor.images.push({path:file.path});
    } else if (!editor.notes.includes(file.path)) editor.notes.push(file.path);
    editor.renderFiles();
  }
  onClose() {
    this.editor.picker = null;
    super.onClose?.();
  }
}

class StickerBackModal extends Modal {
  constructor(system,goal,date) {
    super(system.app);
    this.system = system;
    this.goalId = goal.id;
    this.date = date;
    this.original = goal.backs?.[date] && {...goal.backs[date]};
    this.images = (this.original?.images || []).map(path => ({path}));
    this.notes = [...(this.original?.notes || [])];
  }
  onOpen() {
    const goal = this.system.goals.find(g => g.id === this.goalId);
    this.modalEl.addClass("sj-back-modal");
    this.setTitle(t("贴纸背面","Sticker back"));
    const flip = this.contentEl.createDiv({cls:"sj-back-flip"});
    goalMagnet(flip.createDiv({cls:"sj-back-front",attr:{"aria-hidden":"true"}}),goal);
    const editor = this.editor = flip.createDiv({cls:"sj-back-editor"});
    const head = editor.createDiv({cls:"sj-back-head"});
    goalMagnet(head,goal);
    const caption = head.createDiv();
    caption.createEl("strong",{text:goal.name});
    caption.createDiv({text:this.date});
    const done = goal.checks.includes(this.date);
    head.createSpan({cls:done ? "sj-back-state is-done" : "sj-back-state",text:done ? t("已打卡","Done") :
      this.date > checkinToday() ? t("计划中","Upcoming") : t("未打卡","Not checked in")});
    const area = this.area = editor.createEl("textarea",{attr:{rows:"5","aria-label":t("背面记录","Entry"),
      placeholder:t("今天想记住什么？","What do you want to remember?")}});
    area.value = this.original?.text || "";
    this.files = editor.createDiv({cls:"sj-back-files"});
    this.renderFiles();
    const tools = editor.createDiv({cls:"sj-back-tools"});
    const input = tools.createEl("input",{attr:{type:"file",multiple:"",accept:"image/png,image/jpeg,image/webp"}});
    input.hidden = true;
    input.onchange = () => { this.addImages(input.files); input.value = ""; };
    button(tools,t("添加图片","Add image"),() => input.click(),{icon:"image-plus",cls:"sj-link sj-back-upload"});
    const pick = photo => {
      this.picker = new StickerFilePicker(this,photo);
      this.picker.open();
    };
    button(tools,t("库内图片","Vault image"),() => pick(true),{icon:"images"});
    button(tools,t("关联笔记","Link note"),() => pick(false),{icon:"link",cls:"sj-link sj-back-link"});
    editor.onpaste = event => {
      const files = event.clipboardData?.files;
      if (files?.length) { event.preventDefault(); this.addImages(files); }
    };
    editor.ondragover = event => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
        editor.addClass("is-drop");
      }
    };
    editor.ondragleave = () => editor.classList.remove("is-drop");
    editor.ondrop = event => {
      editor.classList.remove("is-drop");
      if (!event.dataTransfer?.files.length) return;
      event.preventDefault();
      event.stopPropagation();
      this.addImages(event.dataTransfer.files);
    };
    const footer = this.contentEl.createDiv({cls:"sj-back-footer"});
    button(footer,t("取消","Cancel"),() => this.close());
    const save = button(footer,t("保存","Save"),() => this.save(),{cls:"mod-cta sj-back-save"});
    area.onkeydown = event => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.isComposing) {
        event.preventDefault();
        save.click();
      }
    };
    area.focus();
    area.setSelectionRange(area.value.length,area.value.length);
  }
  addImages(files) {
    if (this.busy || this.closed) return;
    const win = this.editor.ownerDocument.defaultView;
    for (const file of files) {
      if (!["image/png","image/jpeg","image/webp"].includes(file.type) || file.size>32*1024*1024) {
        new Notice(t("请选择 32 MB 以内的 PNG、JPEG 或 WebP 图片。","Choose a PNG, JPEG or WebP image up to 32 MB."));
        continue;
      }
      this.images.push({file,url:win.URL.createObjectURL(file)});
    }
    this.renderFiles();
  }
  release(image) {
    if (image.url) this.editor.ownerDocument.defaultView.URL.revokeObjectURL(image.url);
    delete image.url;
    delete image.file;
  }
  renderFiles() {
    this.files.empty();
    const open = async path => {
      const file = backFile(this.app,path);
      if (file) await this.app.workspace.getLeaf("tab").openFile(file);
    };
    const remove = (parent,run) => button(parent,t("从背面移除","Remove from entry"),run,{icon:"x",iconOnly:true,cls:"sj-link sj-back-remove"});
    const unavailable = t("文件已锁定或不存在","Locked or missing file");
    if (this.images.length) {
      const tray = this.files.createDiv({cls:"sj-back-photos"});
      for (const item of this.images) {
        const file = backFile(this.app,item.path);
        const tile = tray.createDiv();
        const preview = button(tile,file?.name || item.file?.name || unavailable,() => open(item.path),
          {cls:"sj-back-photo",iconOnly:true,icon:file || item.url ? null : "file-question"});
        preview.disabled = !file;
        if (file || item.url) preview.createEl("img",{attr:{alt:"",src:item.url || this.app.vault.getResourcePath(file)}});
        remove(tile,() => {
          this.release(item);
          this.images.splice(this.images.indexOf(item),1);
          this.renderFiles();
        });
      }
    }
    for (const path of this.notes) {
      const file = backFile(this.app,path);
      const row = this.files.createDiv({cls:"sj-back-note"});
      const link = button(row,file?.basename || unavailable,() => open(path),{icon:file ? "file-text" : "file-question"});
      link.disabled = !file;
      if (file) link.title = file.path;
      remove(row,() => { this.notes = this.notes.filter(n => n!==path); this.renderFiles(); });
    }
  }
  refreshFiles() {
    this.picker?.close();
    if (!this.closed && this.files) this.renderFiles();
  }
  followRename(from,to) {
    if (this.original) renameBackLinks(this.original,from,to);
    for (const image of this.images) if (image.path) image.path = renamedBackPath(image.path,from,to,backImagePattern);
    this.notes = this.notes.map(path => renamedBackPath(path,from,to,/\.md$/i));
    this.refreshFiles();
  }
  async save() {
    if (this.busy || this.closed) return;
    this.busy = true;
    this.contentEl.inert = true;
    try {
      // A failed settings write can be retried without duplicating photos.
      for (const image of this.images) {
        if (image.path) continue;
        const bytes = await image.file.arrayBuffer();
        const [mime,w,h] = stickerRaster(bytes) || [];
        const ext = {"image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[mime];
        if (!ext || !w || !h) throw Error(t("无法读取图片，请换一张。","Unreadable image. Choose another file."));
        const name = "JotElm-"+this.date+"-"+stamp().slice(3)+"."+ext;
        const path = await this.app.fileManager.getAvailablePathForAttachment(name);
        checkAccess(this.app,path);
        if (!this.system.live) return;
        image.path = (await this.app.vault.createBinary(path,bytes)).path;
        this.release(image);
      }
      await this.system.saveBack(this.goalId,this.date,this.original,{
        text:this.area.value,images:this.images.map(i => i.path),notes:[...this.notes]
      });
    } catch (error) {
      if (!this.closed) this.renderFiles();
      throw error;
    } finally {
      this.busy = false;
      this.contentEl.inert = false;
    }
    this.close();
  }
  close() {
    if (!this.busy || !this.system.live) super.close();
  }
  onClose() {
    this.closed = true;
    this.picker?.close();
    for (const image of this.images) this.release(image);
    this.system.backModal = null;
    this.contentEl.empty();
  }
}

function magnetMenu(event,system,goal,date) {
  event.preventDefault();
  event.stopPropagation();
  system.menu?.hide();
  const menu = system.menu = new Menu();
  menu.addItem(item => item.setTitle(goal.backs?.[date] ? t("查看背面","View entry") : t("翻到背面","Write on back"))
    .setIcon("notebook-pen").onClick(() => system.openBack(goal,date)));
  menu.addItem(item => item.setTitle(t("移到其他日期…","Move to date…")).setIcon("calendar-days").onClick(() => {
    const modal = new Modal(system.app);
    modal.setTitle(t("移动「"+goal.name+"」","Move “"+goal.name+"”"));
    const today = checkinToday();
    const max = goal.checks.includes(date) ? today : checkinPlanEnd(today);
    const input = modal.contentEl.createEl("input",{attr:{type:"date","aria-label":t("移到日期","Move to date"),min:"1900-01-01",max,value:date}});
    const buttons = modal.contentEl.createDiv({cls:"modal-button-container"});
    button(buttons,t("取消","Cancel"),() => modal.close());
    button(buttons,t("移动","Move"),async () => {
      await system.editOccurrence(goal,date,input.value);
      modal.close();
    },{cls:"mod-cta"});
    modal.open();
  }));
  menu.addItem(item => item.setTitle(t("删除这一次","Delete this occurrence")).setIcon("trash-2").setWarning(true)
    .onClick(() => {
      if (!goal.backs?.[date]) return system.editOccurrence(goal,date).catch(report);
      const confirm = new Modal(system.app);
      confirm.setTitle(t("删除这张贴纸和背面记录？","Delete this sticker and its entry?"));
      confirm.contentEl.createEl("p",{text:goal.name+" · "+date});
      confirm.contentEl.createEl("p",{text:t("会保留库里的图片和笔记原件。","Original images and notes will stay in your vault.")});
      const row = confirm.contentEl.createDiv({cls:"modal-button-container"});
      button(row,t("取消","Cancel"),() => confirm.close());
      button(row,t("删除这一次","Delete this occurrence"),async () => {
        await system.editOccurrence(goal,date);
        confirm.close();
      },{cls:"mod-warning"});
      confirm.open();
    }));
  menu.showAtMouseEvent(event);
}

function wireMagnetDrag(board,pin,view) {
  const {system} = view;
  const el = pin.el, cell = board.el.parentElement, grid = cell.parentElement;
  const doc = el.ownerDocument, win = doc.defaultView;
  let drag;
  const targetAt = event => {
    const target = doc.elementFromPoint(event.clientX,event.clientY)?.closest(".sj-m-day[data-date]");
    return target?.parentElement === grid ? target : null;
  };
  const cancel = () => {
    if (!drag) return;
    drag.target?.classList.remove("is-drop","is-blocked");
    grid.classList.remove("is-dragging");
    el.classList.remove("is-moving");
    el.style.removeProperty("transform");
    win.removeEventListener("keydown",escape,true);
    win.removeEventListener("blur",cancel);
    view.cancelMagnetDrag = null;
    drag = null;
  };
  const escape = event => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      pin.moved = true;
      cancel();
    }
  };
  el.oncontextmenu = event => {
    cancel();
    pin.cancelClick();
    magnetMenu(event,system,pin.goal,board.date);
  };
  el.onpointerdown = event => {
    if (event.button!==0 || !event.isPrimary || el.disabled || !pin.pos) return;
    view.cancelMagnetDrag?.();
    pin.moved=false;
    const rect=board.el.getBoundingClientRect();
    const own=el.getBoundingClientRect();
    el.setPointerCapture(event.pointerId);
    drag={id:event.pointerId,x:event.clientX,y:event.clientY,
      w:rect.width-own.width,h:rect.height-own.height,size:own.width};
    view.cancelMagnetDrag = cancel;
    win.addEventListener("keydown",escape,true);
    win.addEventListener("blur",cancel);
  };
  el.onpointermove = event => {
    if (!drag || event.pointerId!==drag.id) return;
    const dx=event.clientX-drag.x, dy=event.clientY-drag.y;
    if (!pin.moved && Math.hypot(dx,dy)<5) return;
    if (!pin.moved) {
      pin.moved=true;
      pin.cancelClick();
      el.addClass("is-moving");
      grid.addClass("is-dragging");
    }
    el.style.transform = "translate("+dx+"px,"+dy+"px)";
    // The pointer remains captured by the source, even over an empty date.
    const target = targetAt(event);
    if (target === drag.target) return;
    drag.target?.classList.remove("is-drop","is-blocked");
    drag.target = target;
    if (target && target!==cell) {
      const error = checkinMoveError(pin.goal,board.date,target.dataset.date,view.today);
      target.addClass(error ? "is-blocked" : "is-drop");
    }
  };
  el.onlostpointercapture = el.onpointercancel = cancel;
  el.onpointerup = event => {
    if (!drag || event.pointerId!==drag.id) return;
    const {x,y,w,h,size}=drag;
    const target = pin.moved && targetAt(event);
    cancel();
    if (!target) return;
    if (target!==cell) {
      system.editOccurrence(pin.goal,board.date,target.dataset.date).catch(report);
      return;
    }
    if (board.filtered) return;
    const pos=[magnetClamp(pin.pos[0]+(event.clientX-x)/Math.max(1,w)),magnetClamp(pin.pos[1]+(event.clientY-y)/Math.max(1,h))];
    const near = (a,b) => Math.hypot((a[0]-b[0])*w,(a[1]-b[1])*h);
    const neighbor = board.pins.filter(p=>p!==pin).sort((a,b)=>near(pos,a.pos)-near(pos,b.pos))[0];
    const swap = neighbor && near(neighbor.pos,pos) < size*.82;
    const moves = [[pin.goal.id,...(swap ? neighbor.pos : pos)]];
    if (swap) moves.push([neighbor.goal.id,...pin.pos]);
    system.placeMagnets(board.date,moves).catch(report);
  };
}

function wireStickerClicks(pin,date,view) {
  const {system} = view;
  const {el,goal} = pin;
  const key = goal.id+"|"+date;
  const clicks = system.stickerClicks;
  pin.cancelClick = () => {
    clearTimeout(clicks.get(key));
    clicks.delete(key);
  };
  const flip = event => {
    event.preventDefault();
    pin.cancelClick();
    if (!pin.moved || !event.detail) system.openBack(goal,date);
  };
  const single = async () => {
    clicks.delete(key);
    const current = system.goals.find(g => g.id === goal.id);
    if (!system.live || !current || !checkinDue(current,date)) return;
    if (date > checkinToday()) return system.openDay(date);
    if (goal.checks.includes(date) === current.checks.includes(date)) await system.markGoal(current,date,view);
  };
  el.onmousedown = event => { if (event.detail === 2) pin.cancelClick(); };
  el.ondblclick = flip;
  el.onclick = event => {
    event.preventDefault();
    if (pin.moved && event.detail) return;
    if (event.detail > 1 || event.altKey || clicks.has(key)) return flip(event);
    if (!event.detail) return single().catch(report);
    // Wait for the second click before committing a check-in and replacing the DOM.
    clicks.set(key,setTimeout(() => single().catch(report),390));
  };
}

function createMagnetBoard(cell,planned,date,week,view) {
  const el = cell.createDiv({cls:"sj-m-board"});
  const board = {el,date,week,pins:[],filtered:!!view.goalId};
  const system = view.system;
  const today = view.today || checkinToday();
  const future = date > today;
  for (const goal of planned) {
    const done = !future && goal.checks.includes(date);
    const seed = magnetSeed(date+"|"+goal.id);
    const label = date+" · "+goal.name+" · "+(future ? t("查看计划","View schedule") : done ? t("取消打卡","Undo check-in") : date===today ? t("打卡","Check in") : t("补打卡","Log past check-in"));
    const pin = {goal,seed};
    const hint = goal.backs?.[date] ? t("双击查看背面记录","Double-click to view entry") : t("双击翻到背面","Double-click to write on back");
    const btn = pin.el = el.createEl("button",{cls:"sj-h-button sj-m-pin",attr:{type:"button",title:label+"\n"+hint,"aria-label":label+" · "+hint}});
    if (goal.backs?.[date]) btn.addClass("has-back");
    wireStickerClicks(pin,date,view);
    btn.setAttr("aria-pressed",String(done));
    btn.tabIndex = date===system.day() ? 0 : -1;
    btn.style.setProperty("--m-angle",((seed>>>16)%31-15)+"deg");
    goalMagnet(btn,goal);
    wireMagnetDrag(board,pin,view);
    board.pins.push(pin);
  }
  board.pins.sort((a,b) => a.seed-b.seed);
  return board;
}

// The period controls describe the charts and counts. The full-year calendar
// can page independently, so a short period still has a useful yearly context.

function reportRange(period,offset,custom,today,earliest) {
  if (period === "自定义") return custom;
  if (period === "全部") return [earliest,today];
  const first = moment(today,dayFormat);
  const months = {"月":1,"季":3,"半年":6,"年":12}[period];
  if (months) first.startOf("month").subtract(first.month()%months,"months").add(offset*months,"months");
  else first.startOf("isoWeek").add(offset,"weeks");
  const last = first.clone().add(months || 1,months ? "months" : "weeks").subtract(1,"day").format(dayFormat);
  return [first.format(dayFormat),last < today ? last : today];
}

const insightNumber = value => value.toLocaleString(uiEnglish ? "en-US" : "zh-CN");
const reportMonthLabel = n => t(n+"月",["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][n-1]);
const reportPeriodName = key => t(key,({"周":"Week","月":"Month","季":"Quarter","半年":"6 months","年":"Year","全部":"All","自定义":"Custom"})[key] || key);
const reportInterval = unit => t("按"+unit+"统计",({"天":"Daily","周":"Weekly","月":"Monthly","年":"Yearly"})[unit]);
const reportStatuses = new Map([["进行中","In progress"],["等待中","Waiting"],["暂停","On hold"],["已完成","Completed"],["待开始","Not started"],["已归档","Archived"],["已取消","Canceled"]]);
const reportStatusLabel = key => t(key==="暂停" ? "已搁置" : key,reportStatuses.get(key) ?? key);
const reportCount = (n,noun) => insightNumber(n)+" "+noun+(n===1 ? "" : "s");
const reportDays = n => t(n+" 天",reportCount(n,"day"));
const insightWords = rows => rows.reduce((n,r) => n+r.words,0);
const insightDate = day => new Date(day).getTime();
const insightISO = ms => new Date(ms).toISOString().slice(0,10);
const insightDays = (a,b) => Math.round((insightDate(b)-insightDate(a))/86400000)+1;
function insightGroups(rows,field) {
  const map = new Map();
  for (const row of rows) {
    const key = row[field];
    if (!map.has(key)) map.set(key,[]);
    map.get(key).push(row);
  }
  return map;
}

function insightTrend(start,end,created) {
  const days = insightDays(start,end);
  const unit = days<=31 ? "天" : days<=126 ? "周" : days<=730 ? "月" : "年";
  const key = d => unit==="周" ? insightISO(insightDate(d)-((new Date(d).getUTCDay()+6)%7)*86400000)
    : d.slice(0,unit==="天" ? 10 : unit==="月" ? 7 : 4);
  const buckets = new Map();
  let cursor = start;
  while (cursor<=end) {
    const id = key(cursor);
    const dt = new Date(id.length===4 ? id+"-01-01" : id.length===7 ? id+"-01" : id);
    if (unit==="年") dt.setUTCFullYear(dt.getUTCFullYear()+1);
    else if (unit==="月") dt.setUTCMonth(dt.getUTCMonth()+1);
    else dt.setUTCDate(dt.getUTCDate()+(unit==="周" ? 7 : 1));
    const next = insightISO(+dt);
    const last = next>end ? end : insightISO(+dt-86400000);
    const label = unit==="年" ? id : unit==="月" ? reportMonthLabel(Number(id.slice(5))) : cursor.slice(5).replace("-","/");
    buckets.set(id,{start:cursor,end:last,label,created:[]});
    cursor = next;
  }
  for (const r of created) buckets.get(key(r.created)).created.push(r);
  return {unit,items:[...buckets.values()]};
}

function insightHelp(app,kind) {
  const popup = new Modal(app);
  popup.setTitle(reportMenuLabel(kind));
  const lines = kind==="project" ? [
    [t("添加事项","Add an item"),t("用右上角的加号新建，或给笔记添加「类型: 事项」。原有项目自动显示在长期主线里。","Use + or set type: item. Existing projects appear in Long-term.")],
    [t("切换分组","Change groups"),t("点标题旁的编辑按钮，可以在长期主线和短期目标之间切换。原有笔记和进展会保留。","Edit the item to switch between Long-term and Short-term. Its notes and updates stay in place.")],
    [t("事项标签","Item labels"),t("新建或编辑事项时可以选择多个标签，也可以留空。点击顶部标签图标管理名称、颜色、图标和顺序。事项标签单独保存在笔记属性中，改名或删除标签只更新 JotElm 里的显示。","Select any number of labels when creating or editing an item. Manage names, colors, icons and order with the labels button. Notes store label keys separately from tags. Renaming and deleting labels only changes their display in JotElm.")],
    [t("时间线","Timeline"),t("记录会追加到「进展与决定」，也可以补记过去的进展。点击记录可回到原文。","Updates are appended to Progress and decisions. You can backdate an update or click an entry to open the original note.")],
    [t("相关资料","Related material"),t("在其他笔记中插入 [[事项名]]，或从事项页链接资料。这里会列出双向关联的笔记、问题、未完成的待办和附件。","Link a note with [[Item name]] to collect references, open tasks and attachments.")]
  ] : kind==="note" ? [
    [t("笔记范围","Which notes count?"),t("统计库里的 Markdown 笔记，跳过「附件」和设置中指定的附件目录。每篇笔记只计一次。","Counts each Markdown note once, excluding attachment folders.")],
    [t("字数分布","Word distribution"),t("默认按左侧一级文件夹汇总，包含子文件夹。切换到「所在文件夹」可分开查看各级目录。直接放在库里的笔记归入「根目录」。","Top-level folders include their subfolders. Choose Parent folder to count each folder separately. Notes outside any folder appear under Vault root.")],
    [t("优先按类型","By type"),t("先读取笔记属性「类型」或 type，没填时沿用一级文件夹。移动笔记或改名后，报表跟随当前路径更新。","Uses the type property first, then the top-level folder. The report follows moves and renames.")],
    [t("正文字数","Word count"),t("按当前正文估算。中文单字、外文单词各计一字，忽略属性、图片和常用 Markdown 标记。按创建日归类，编辑旧文会更新原来的字数。","Estimates words from the current body, counting Chinese characters individually. Properties, images and common Markdown syntax are excluded. Edits update totals for the original creation date.")]
  ] : [
    [t("月历","Calendar"),t("点击日期查看当天清单。单击贴纸打卡，双击翻到背面记录文字、图片和笔记。拖动可改期，右键可删除单次安排。选中全部目标时，还能在同一格内调整贴纸位置。","Click a date to see its checklist. Click a sticker to check in. Double-click for text, photos and note links. Drag to reschedule or right-click to remove one occurrence. With all goals selected, drag within a date to rearrange stickers.")],
    [t("连续天数","Streaks"),t("在所选时间内，计划日完成任意一项即可延续。休息日跳过，今天尚未打卡不会提前中断。","Complete at least one goal on each scheduled day in this period. Rest days are skipped. An unfinished day will not break your streak until the day ends.")],
    [t("全勤","Perfect days"),t("完成当天的所有计划即计为全勤。归档目标的历史记录仍计入报表。","A perfect day means you completed every scheduled goal. Archived goals still count toward past results.")]
  ];
  if (kind==="note") lines.push([t("创建日期","Creation date"),t("优先读取「创建」、created 或「日期」，日记还可从文件名取日期。没有标注时采用文件创建时间。年度热力图单独翻年，点击有颜色的格子可查原文。","Uses the created or date property, then the filename for daily notes, then the file’s creation time. The heatmap has its own year selector. Click a colored cell to see the source notes.")]);
  for (const [label,explain] of lines) {
    const row = popup.contentEl.createDiv({cls:"sj-r-explain"});
    row.createEl("strong",{text:label});
    row.createDiv({text:explain});
  }
  popup.open();
}

const NOTE_GROUP_KEY = "roadmap-journal:note-group";
const NOTE_GROUPS = new Map([["folder","一级文件夹"],["directory","所在文件夹"],["type","优先按类型"]]);

class InsightPanel {
  constructor(view) {
    this.view = view;
    this.app = view.app;
    const group = this.app.loadLocalStorage(NOTE_GROUP_KEY);
    this.groupBy = NOTE_GROUPS.has(group) ? group : "folder";
    this.period = "年";
    this.offset = 0;
    this.metric = "count";
    this.year = null;
  }
  async open(row,modal) {
    checkAccess(this.app,row.path);
    const file = this.app.vault.getAbstractFileByPath(row.path);
    if (!file || file!==row.file) throw Error(t("这篇笔记已移动或删除，请刷新报表。","This note was moved or deleted. Refresh the report."));
    await this.app.workspace.getLeaf("tab").openFile(file);
    modal?.close();
  }
  link(list,row,modal) {
    const b = habitButton(list,t("打开 ","Open ")+row.path,"file-text",() => this.open(row,modal),"sj-r-link",true);
    const text = b.createSpan({cls:"sj-r-filename"});
    text.createEl("strong",{text:row.title});
    text.createEl("small",{text:row.directory || t("根目录","Vault root")});
    if (row.type && row.type!==row.directory) b.createSpan({cls:"sj-r-kind",text:row.type});
    b.createSpan({cls:"sj-r-words",text:t(insightNumber(row.words)+" 字",reportCount(row.words,"word"))});
    b.createEl("time",{text:row.created});
    habitIcon(b,"arrow-up-right");
  }
  showFiles(title,rows) {
    if (!rows.length) return;
    const popup = new Modal(this.app);
    const guards=privacyByApp.get(this.app)?.popups;
    guards?.add(popup);
    popup.onClose=()=>guards?.delete(popup);
    popup.modalEl.addClass("sj-r-modal");
    popup.setTitle(title);
    const search = popup.contentEl.createEl("input",{attr:{type:"search",placeholder:t("搜索标题或路径","Search by title or path"),"aria-label":t("搜索标题或路径","Search by title or path")}});
    const results = popup.contentEl.createDiv({cls:"sj-r-results"});
    const sorted = rows.slice().sort((a,b) => b.created.localeCompare(a.created)||a.title.localeCompare(b.title,uiEnglish ? "en-US" : "zh-CN"));
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      const filtered = q ? sorted.filter(r => r.path.toLowerCase().includes(q)) : sorted;
      results.empty();
      const summary=t("共 "+filtered.length+" 篇 · 按创建日期排列",
        reportCount(filtered.length,"note")+" · Sorted by creation date");
      results.createDiv({cls:"sj-r-count",text:summary});
      let limit=0;
      const more = () => {
        for (const row of filtered.slice(limit,limit+50)) this.link(results,row,popup);
        limit+=50;
        if (filtered.length>limit) {
          const next = habitButton(results,t("显示更多","Show more"),"chevron-down",() => { next.remove(); more(); });
        }
      };
      more();
    };
    search.oninput = draw;
    draw();
    popup.open();
    search.focus();
  }
  controls(parent,start,end) {
    const bar = parent.createDiv({cls:"sj-h-row sj-r-controls"});
    const left = bar.createDiv({cls:"sj-h-actions"});
    const date = moment(start,dayFormat);
    const year = start.slice(0,4)+t(" 年","");
    const month=date.month()+1, quarter=Math.ceil(month/3);
    const names = {"年":year,"月":t(year+" "+month+" 月",reportMonthLabel(month)+" "+year),
      "季":t(year+" 第 "+quarter+" 季度","Q"+quarter+" "+year),
      "半年":t(year+(month<=6 ? " 上半年" : " 下半年"),(month<=6 ? "H1 " : "H2 ")+year),
      "全部":t("全部时间","All time"),"自定义":reportPeriodName("自定义"),"周":habitMD(start)+" – "+habitMD(end)};
    left.createEl("h2",{text:names[this.period]});
    const move = (period,offset) => {
      this.offset=offset;
      this.period=period;
      this.year=null;
      this.draw();
    };
    if (this.period!=="全部" && this.period!=="自定义") {
      habitArrow(left,t("上一期","Previous period"),-1,() => move(this.period,this.offset-1),start<="1900-01-01");
      habitArrow(left,t("下一期","Next period"),1,() => move(this.period,this.offset+1),!this.offset);
      if (this.offset) habitButton(left,t("本期","Current"),null,() => move(this.period,0),"sj-h-reset");
    }
    const choices = bar.createDiv({cls:"sj-r-period"});
    for (const key of ["周","月","季","半年","年","全部","自定义"]) {
      const b = habitButton(choices,reportPeriodName(key),null,() => {
        if (key==="自定义") this.custom ||= [start,end];
        move(key,0);
      });
      b.setAttr("aria-pressed",String(key===this.period));
    }
    if (this.period==="自定义") {
      const dates = parent.createDiv({cls:"sj-h-actions sj-r-dates"});
      const inputs = (this.draft || this.custom).map((value,i) => {
        if (i) dates.createSpan({text:t("至","to")});
        const input = dates.createEl("input",{attr:{type:"date",min:"1900-01-01",max:this.today,value,"aria-label":i?t("结束日期","End date"):t("开始日期","Start date")}});
        input.oninput = () => this.draft=inputs.map(d=>d.value);
        return input;
      });
      habitButton(dates,t("应用","Apply"),null,() => {
        const [a,b]=inputs.map(d=>d.value);
        if (!validCheckinDate(a)||!validCheckinDate(b)||a>b||b>this.today) throw Error(t("请选择截至今天的有效日期范围。","Choose a valid date range ending today or earlier."));
        this.custom=[a,b]; this.draft=null;
        move("自定义",0);
      },"sj-h-primary");
    }
    parent.createDiv({cls:"sj-r-caption",text:start+" — "+end+(this.skipped ? t(" · 跳过 "+this.skipped+" 篇无法读取的文件"," · Skipped "+reportCount(this.skipped,"unreadable file")) : "")});
  }


  mount(container,rows,today) {
    this.root=container;
    this.today=today;
    this.skipped=rows.skipped;
    this.rows=rows.filter(r=>r.created<=today).sort((a,b)=>b.created.localeCompare(a.created)||b.file.stat.ctime-a.file.stat.ctime);
    this.draw();
  }
  draw() {
    const parent = this.root;
    const scroll = this.view.contentEl.scrollTop;
    const focus = habitFocus(parent);
    parent.empty();
    const earliest = this.rows.at(-1)?.created || this.today;
    const [start,end] = reportRange(this.period,this.offset,this.custom,this.today,earliest);
    const inRange = d => d && d>=start && d<=end;
    const created = this.rows.filter(r=>inRange(r.created));
    const newLabel=t("新建笔记","New notes");
    this.controls(parent,start,end);
    const totals = parent.createDiv({cls:"sj-r-summary"});
    const metric = (name,value,unit,rows) => {
      const item = rows?.length ? habitButton(totals,t("查看"+name+" · "+rows.length+"篇","View "+name+" · "+rows.length),null,
        () => this.showFiles(name,rows),"sj-r-stat",true) : totals.createDiv({cls:"sj-r-stat"});
      item.createSpan({text:name});
      const number = item.createDiv();
      number.createEl("strong",{text:insightNumber(value)});
      if (!uiEnglish) number.createSpan({text:unit});
    };
    metric(newLabel,created.length,"篇",created);
    metric(t("正文字数","Word count"),insightWords(created),"字");
    metric(t("创作天数","Writing days"),new Set(created.map(r=>r.created)).size,"天");
    metric(t("日均新建","Notes per day"),+(created.length/insightDays(start,end)).toFixed(2),"篇");
    if (!this.rows.length) {
      const empty=parent.createDiv({cls:"sj-r-onboard"});
      habitIcon(empty,"notebook-text");
      const message=empty.createDiv();
      message.createEl("strong",{text:t("还没有可统计的笔记","No notes yet")});
      message.createDiv({text:t("创建一篇 Markdown 笔记后，这里会自动更新。","Create a Markdown note to see it here.")});
    }
    this.heatmap(parent,Number(end.slice(0,4)));
    if (this.rows.length) {
      const charts=parent.createDiv({cls:"sj-r-charts"});
      this.trend(charts,start,end,created);
      this.distribution(charts,created);
      const recent=parent.createDiv({cls:"sj-r-recent"});
      const head=recent.createDiv({cls:"sj-h-row"});
      head.createEl("h3",{text:t("最近新建的笔记","Recent notes")});
      if (created.length) habitButton(head,t("查看全部 "+created.length+" 篇","View all "+created.length),"arrow-up-right",()=>this.showFiles(newLabel,created));
      for (const row of created.slice(0,5)) this.link(recent,row);
      if (!created.length) recent.createDiv({cls:"sj-h-empty",text:t("这个时间段没有新建笔记。","No new notes in this period.")});
    }
    this.view.contentEl.scrollTop=scroll;
    restoreHabitFocus(parent,focus);
  }

  heatmap(parent,fallback) {
    const y=this.year || fallback;
    const current=Number(this.today.slice(0,4));
    const start=y+"-01-01", end=y+"-12-31";
    const count=insightDays(start,end);
    const rows=this.rows.filter(r=>r.created.startsWith(y+"-"));
    const grouped=insightGroups(rows,"created");
    const max=Math.max(1,...Array.from(grouped.values(),list=>list.length));
    const title=t("笔记创建热力图","Note creation heatmap");
    const card=parent.createDiv({cls:"sj-r-panel sj-r-calendar"});
    const head=card.createDiv({cls:"sj-h-row"});
    head.createEl("h3",{text:title});
    const arrows=head.createDiv({cls:"sj-h-actions"});
    const change=year=>{ this.year=year; this.draw(); };
    habitArrow(arrows,t("热力图上一年","Previous heatmap year"),-1,()=>change(y-1),y<=1900);
    const back=habitButton(arrows,y+t(" 年",""),null,()=>change(current),"sj-r-year");
    back.title=t("回到今年","Back to this year");
    habitArrow(arrows,t("热力图下一年","Next heatmap year"),1,()=>change(y+1),y>=current);
    const grid=activityGrid(card,start,end);
    const foot=card.createDiv({cls:"sj-h-row sj-r-heatfoot"});
    const summary=t(y+" 年共新建 "+insightNumber(rows.length)+" 篇 · 活跃 "+grouped.size+" 天",
      reportCount(rows.length,"note")+" created in "+y+" · "+reportCount(grouped.size,"active day"));
    const info=foot.createSpan({text:summary});
    const key=foot.createDiv({cls:"sj-r-key"});
    key.createSpan({text:t("少","Less")});
    for (let n=0;n<5;n++) key.createEl("i",{cls:"sj-r-l"+n});
    key.createSpan({text:t("多","More")});
    let chosen;
    const cells=[];
    const startMS=insightDate(start);
    for (let day=0;day<count;day++) {
      const date=insightISO(startMS+day*86400000);
      if (date>this.today) {
        grid.createSpan({cls:"sj-r-future",attr:{title:date+t(" · 尚未到来"," · Upcoming")}});
        continue;
      }
      const list=grouped.get(date) || [];
      const level=max<=8 ? Math.ceil(4*list.length/Math.max(4,max)) : Math.ceil(4*Math.log1p(list.length)/Math.log1p(max));
      const label=date+" · "+t("新建 "+list.length+" 篇笔记",reportCount(list.length,"note")+" created");
      const tile=habitButton(grid,label,null,()=>this.showFiles(label,list),"sj-r-day sj-r-l"+level,true);
      tile.dataset.date=date;
      if (!list.length) tile.setAttr("aria-disabled","true");
      if (date===this.today) tile.setAttr("aria-current","date");
      tile.onfocus=tile.onmouseenter=()=>info.setText(label);
      tile.onblur=tile.onmouseleave=()=>info.setText(summary);
      cells.push(tile);
      if (list.length) chosen=tile;
    }
    activityKeys(grid,cells,chosen);
  }


  trend(parent,start,end,created) {
    const {unit,items}=insightTrend(start,end,created);
    const panel=parent.createDiv({cls:"sj-r-panel sj-r-trend"});
    const head=panel.createDiv({cls:"sj-h-row"});
    head.createEl("h3",{text:t("笔记增长","Note growth")});
    habitTabs(head,[["count",t("篇数","Notes")],["words",t("字数","Words")]],
      this.metric,key=>{this.metric=key;this.draw();});
    const words=this.metric==="words";
    const unitText=t(words ? "字":"篇","");
    const footer=panel.createDiv({cls:"sj-r-series"});
    const label=words?t("正文字数","Words"):t("新建","Created");
    const total=words?insightWords(created):created.length;
    const row=footer.createSpan();
    row.createEl("i",{cls:"sj-r-color0"});
    row.createSpan({text:label+" "+insightNumber(total)+unitText});
    const hint=footer.createSpan({text:reportInterval(unit)});
    if (!total) {
      panel.createDiv({cls:"sj-h-empty",text:words?t("这段时间没有可统计的正文。","No text to count in this period."):t("这段时间还没有记录。","No activity in this period.")});
      return;
    }
    for (const item of items) item.value=words ? insightWords(item.created) : item.created.length;
    const peak=Math.max(...items.map(i=>i.value));
    const scale=Math.pow(10,Math.floor(Math.log10(peak)));
    const max=Math.ceil(peak/scale*2)*scale/2;
    const scroll=panel.createDiv({cls:"sj-r-plot-scroll"});
    const plot=scroll.createDiv({cls:"sj-r-plot"});
    plot.style.minWidth=items.length*9+"px";
    for (const value of new Set([0,Math.round(max/2),max])) {
      const guide=plot.createDiv({cls:"sj-r-guide"});
      guide.style.bottom=value/max*100+"%";
      guide.createSpan({text:value>=1000 ? +(value/1000).toFixed(1)+"k" : String(value)});
    }
    const stride=Math.ceil(items.length/6);
    items.forEach((item,i)=>{
      const slot=plot.createDiv({cls:"sj-r-slot"});
      const dates=item.start===item.end ? item.start : item.start+" — "+item.end;
      const summary=label+" "+insightNumber(item.value)+unitText;
      const text=dates+" · "+summary;
      const bar=habitButton(slot,text,null,()=>this.showFiles(text,item.created),"sj-r-bar sj-r-color0",true);
      if (!item.value) bar.setAttr("aria-disabled","true");
      bar.createEl("i").style.height=100*item.value/max+"%";
      bar.onmouseenter=bar.onfocus=()=>hint.setText(item.label+" · "+summary);
      bar.onmouseleave=bar.onblur=()=>hint.setText(reportInterval(unit));
      if (i%stride===0) slot.createSpan({text:item.label});
    });
  }

  distribution(parent,rows) {
    const panel=parent.createDiv({cls:"sj-r-panel sj-r-mix"});
    const head=panel.createDiv({cls:"sj-h-row"});
    head.createEl("h3",{text:t("字数分布","Word distribution")});
    const group=head.createEl("select",{cls:"sj-r-group",attr:{"aria-label":t("字数分组方式","Group word counts by")}});
    for (const [value,label] of NOTE_GROUPS) group.createEl("option",{text:t(label,({folder:"Top-level folder",directory:"Parent folder",type:"By type"})[value]),attr:{value}});
    group.value=this.groupBy;
    group.onchange=()=>{
      this.groupBy=group.value;
      this.app.saveLocalStorage(NOTE_GROUP_KEY,this.groupBy);
      this.draw();
    };
    const grouped=insightGroups(rows,this.groupBy);
    const total=insightWords(rows);
    if (!total) {
      panel.createDiv({cls:"sj-h-empty",text:t("本期没有可统计的正文。","No text to count in this period.")});
      return;
    }
    const groups=[...grouped].map(([key,group])=>({
      name:key || (grouped.has(t("根目录","Vault root")) ? t("根目录 /","Vault root /") : t("根目录","Vault root")),
      group,value:insightWords(group)
    }))
      .sort((a,b)=>b.value-a.value);
    const palette=["#278650","#478cd4","#d4a138","#9368cc","#299f9d","#dc7460","#63758e","#a68b74"];
    const body=panel.createDiv({cls:"sj-r-types"});
    const ring=body.createDiv({cls:"sj-r-ring"});
    const legend=body.createDiv();
    const stops=[];
    let offset=0;
    groups.forEach(({name,group,value},i)=>{
      const color=palette[i] ||
        "hsl("+Math.round(i*137.508%360)+", 51%, 50%)";
      const pct=100*value/total;
      if (pct) stops.push(color+" "+offset+"% "+(offset+pct)+"%");
      offset+=pct;
      const amount=t(insightNumber(value)+" 字",reportCount(value,"word"));
      const text=name+" · "+amount+" · "+pct.toFixed(1)+"%";
      const row=habitButton(legend,text,null,()=>this.showFiles(text,group),"sj-r-category",true);
      row.style.setProperty("--category",color);
      row.createEl("i");
      row.createSpan({text:name});
      row.createEl("b",{text:amount});
      row.createEl("small",{text:+pct.toFixed(1)+"%"});
    });
    ring.style.backgroundImage="conic-gradient("+stops.join(",")+")";
    const label=ring.createDiv();
    label.createEl("strong",{text:insightNumber(total)});
    label.createSpan({text:t("字","words")});
  }
}

// A planned deadline and an actual finish date are deliberately independent.
function setItemStatus(fm,status,completedDate=checkinToday()) {
  const key=itemField(fm,"status");
  const done=status==="已完成";
  if (done && !validCheckinDate(completedDate)) throw Error(t("请选择有效的结束日期。","Choose a valid end date."));
  fm[key]=key==="状态" ? (status==="暂停" ? "已搁置" : status) : reportStatuses.get(status).toLowerCase();
  // Some older notes use a boolean flag alongside (or instead of) a date.
  const flags=/^(完成|completed|done)$/i;
  for (const k of Object.keys(fm)) if (flags.test(k) && typeof fm[k]==="boolean") fm[k]=done;
  const dates=itemDateKeys(fm);
  if (!done) {
    for (const k of dates) fm[k]=null;
  } else {
    const dateKey=itemField(fm,"completed");
    if (!dates.length && fm[dateKey]!=null && fm[dateKey]!=="")
      throw Error(t("请在原文中检查完成日期。","Check the completion date in the original note."));
    fm[dateKey]=completedDate;
  }
}

async function newItemSource(app,values) {
  const long=values.group==="long";
  const today=checkinToday();
  let body=t("## 进展与决定\n","## Progress and decisions\n");
  let fm={}, yaml;
  if (long) {
    const paths=["模板/项目模板.md","Templates/Project template.md"];
    if (uiEnglish) paths.reverse();
    const template=paths.map(path=>app.vault.getAbstractFileByPath(path)).find(file=>file instanceof TFile);
    if (template) {
      checkAccess(app,template.path);
      body=(await app.vault.cachedRead(template)).replaceAll("{{date}}",today);
      checkAccess(app,template.path);
      const header=body.match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m);
      if (header?.index===0) {
        yaml=require("obsidian");
        fm=yaml.parseYaml(header[1]) || {};
        if (typeof fm!=="object" || Array.isArray(fm)) throw Error(t("请检查项目模板的属性。","Check the project template properties."));
        body=body.slice(header[0].length);
      }
    } else body=t("## 怎样算完成\n\n","## Definition of done\n\n")+body;
  }
  const type=["类型","type"].find(k=>Object.hasOwn(fm,k)) || t("类型","type");
  fm[type]=type==="类型" ? "事项" : "item";
  if (!Object.keys(fm).some(k=>/^(创建|创建日期|创建时间|日期|date|created(?:[-_ ]?(?:at|date))?)$/i.test(k))) fm[t("创建","created")]=today;
  setItemStatus(fm,values.completed ? "已完成" : "进行中",values.completed);
  if (long) {
    fm[itemField(fm,"completed")] ??= null;
    fm[nextField(fm)] ??= null;
  }
  for (const field of ["group","start","due","cover"]) {
    const key=itemField(fm,field);
    const value=values[field];
    if (value || field==="due" && Object.hasOwn(fm,key)) fm[key]=value ? itemPropertyValue(field,value) : null;
  }
  if (values.labels.length) writeItemLabels(fm,values.labels);
  const properties=yaml ? yaml.stringifyYaml(fm).trimEnd() :
    Object.entries(fm).map(([k,v])=>k+": "+(Array.isArray(v) || k===itemField(fm,"cover") ? JSON.stringify(v) : v ?? "")).join("\n");
  return "---\n"+properties+"\n---\n"+(body.startsWith("\n") || body.startsWith("\r\n") ? "" : "\n")+body;
}

function itemPropertyValue(field,value) {
  if (field==="group") return t(itemGroupLabel(value),value);
  return value;
}

function writeItemLabels(fm,ids) {
  // These are stable keys, independent of the displayed name. Keep native tags intact.
  let key=itemField(fm,"labels");
  if (!Object.hasOwn(fm,key) && key==="itemlabels") key="itemLabels";
  const old=fm[key];
  if (old!=null && typeof old!=="string" && !(Array.isArray(old) && old.every(v=>typeof v==="string")))
    throw Error(t("请检查原文中的事项标签。","Check the item labels in the original note."));
  fm[key]=ids;
}

function labelStyle(el,label) {
  el.style.setProperty("--sj-label-color",label.color);
  el.dataset.labelId=label.id;
  return el;
}

function labelChip(parent,label,onClick) {
  const name=labelName(label);
  const chip=onClick ? button(parent,name,onClick,{cls:"sj-label-chip",icon:label.icon})
    : parent.createSpan({cls:"sj-label-chip",attr:{title:name}});
  if (!onClick) {
    habitIcon(chip,label.icon);
    chip.createSpan({text:name});
  }
  return labelStyle(chip,label);
}

class ItemLabelField {
  constructor(parent,system,ids) {
    this.system=system;
    this.initial=labelsFor(system.itemLabels,ids).map(l=>l.id);
    this.selected=new Set(this.initial);
    const field=parent.createDiv({cls:"sj-label-field"});
    const head=field.createDiv({cls:"sj-label-head"});
    head.createSpan({text:t("标签（可多选）","Labels (optional)")});
    const open=add=>new ItemLabelsModal(system,id=>{
      if (id) this.selected.add(id);
      this.draw();
    },add).open();
    button(head,t("管理标签","Manage labels"),()=>open(false),{cls:"sj-label-link",icon:"settings-2"});
    this.box=field.createDiv({cls:"sj-label-options",attr:{role:"group","aria-label":t("事项标签","Item labels")}});
    this.add=()=>open(true);
    this.draw();
  }
  draw() {
    this.box.empty();
    const library=this.system.itemLabels;
    const known=library.labels.filter(l=>!l.legacy || this.initial.includes(l.id));
    const imported=labelsFor(library,this.initial).filter(l=>!known.some(k=>k.id===l.id));
    for (const l of [...known,...imported]) {
      const chip=labelChip(this.box,l,()=>{
        if (!this.selected.delete(l.id)) this.selected.add(l.id);
        chip.setAttr("aria-pressed",String(this.selected.has(l.id)));
      });
      chip.setAttr("aria-pressed",String(this.selected.has(l.id)));
    }
    button(this.box,t("新建标签","New label"),this.add,{cls:"sj-label-add",icon:"plus"});
  }
  value() {
    return [...this.selected].filter(id=>!this.system.itemLabels.removed.includes(id));
  }
  changed() {
    return this.selected.size!==this.initial.length || this.initial.some(id=>!this.selected.has(id));
  }
}

class ItemLabelsModal extends Modal {
  constructor(system,changed,create=false) {
    super(system.app);
    this.system=system;
    this.changed=changed;
    this.create=create;
  }
  onOpen() {
    privacyByApp.get(this.app)?.popups?.add(this);
    this.modalEl.addClass("sj-label-modal");
    this.create ? this.edit() : this.list();
  }
  onClose() {
    privacyByApp.get(this.app)?.popups?.delete(this);
    this.contentEl.empty();
  }
  async save(previous,labels,removed=previous.removed,added) {
    if (this.busy) return;
    this.busy=true;
    try {
      await this.system.saveLabels(previous,{...previous,labels,removed});
      if (!this.contentEl.isConnected) return;
      this.changed?.(added);
      if (this.create) this.close();
      else this.list();
    } finally { this.busy=false; }
  }
  visibleLabels(lib) {
    const used=new Set();
    for (const leaf of this.app.workspace.getLeavesOfType(CHECKIN_REPORT)) {
      for (const row of leaf.view?.panels?.get("project")?.rows || []) {
        if (!hiddenPath(this.app,row.path)) for (const id of row.labelIds) used.add(id);
      }
    }
    return lib.labels.filter(l=>!l.legacy || used.has(l.id));
  }
  list() {
    const lib=this.system.itemLabels;
    const root=this.contentEl;
    const top=root.querySelector(".sj-label-list")?.scrollTop || 0;
    root.empty();
    this.setTitle(t("管理标签","Manage labels"));
    const head=root.createDiv({cls:"sj-label-head"});
    head.createSpan({text:t("拖动或用箭头调整顺序","Drag or use the arrows to reorder")});
    button(head,t("新建标签","New label"),()=>this.edit(),{cls:"sj-label-link",icon:"plus"});
    const list=root.createDiv({cls:"sj-label-list"});
    const visible=this.visibleLabels(lib);
    const move=(from,to)=>{
      if (from===to || !visible.includes(from) || !visible.includes(to)) return;
      const labels=lib.labels.slice();
      const target=labels.indexOf(to);
      labels.splice(labels.indexOf(from),1);
      labels.splice(target,0,from);
      return this.save(lib,labels);
    };
    if (!visible.length) list.createDiv({cls:"sj-label-empty",text:t("还没有标签","No labels yet")});
    let dragging;
    visible.forEach((l,i)=>{
      const row=list.createDiv({cls:"sj-label-row"});
      row.draggable=true;
      habitIcon(row,"grip-vertical");
      const cell=row.createDiv({cls:"sj-label-name"});
      labelChip(cell,l,()=>this.edit(l));
      if (l.legacy) cell.createSpan({cls:"sj-label-legacy",text:t("旧分类","Legacy")});
      const action=(name,icon,fn)=>button(row,name+" · "+labelName(l),fn,{cls:"sj-label-action",icon,iconOnly:true});
      action(t("上移","Move up"),"chevron-up",()=>move(l,visible[i-1])).disabled=i===0;
      action(t("下移","Move down"),"chevron-down",()=>move(l,visible[i+1])).disabled=i===visible.length-1;
      action(t("编辑","Edit"),"pencil",()=>this.edit(l));
      action(t("删除","Delete"),"trash-2",()=>this.confirmDelete(lib,l)).addClass("sj-label-trash");
      row.ondragstart=e=>{
        dragging=l;
        e.dataTransfer.effectAllowed="move";
        e.dataTransfer.setData("application/x-jotelm-label",l.id);
      };
      row.ondragover=e=>{
        if (!dragging || dragging===l) return;
        e.preventDefault();
        row.dataset.over=visible.indexOf(dragging)<i ? "after" : "before";
      };
      row.ondragleave=()=>delete row.dataset.over;
      row.ondragend=()=>{dragging=null; for (const r of list.children) delete r.dataset.over;};
      row.ondrop=e=>{
        e.preventDefault();
        delete row.dataset.over;
        if (dragging) Promise.resolve(move(dragging,l)).catch(report);
      };
    });
    list.scrollTop=top;
    const foot=root.createDiv({cls:"modal-button-container"});
    button(foot,t("完成","Done"),()=>this.close(),{cls:"mod-cta"});
  }
  confirmDelete(lib,l) {
    this.setTitle(t("删除标签","Delete label"));
    this.contentEl.empty();
    labelChip(this.contentEl,l);
    this.contentEl.createEl("p",{text:t("此标签将从所有事项中移除。事项和原始笔记会保留。","This removes the label from all items. Your items and original notes will be kept.")});
    const foot=this.contentEl.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),()=>this.list());
    button(foot,t("确认删除","Delete label"),()=>this.save(lib,lib.labels.filter(v=>v!==l),[...lib.removed,l.id]),{cls:"mod-warning"});
  }
  edit(current) {
    const lib=this.system.itemLabels;
    const original=current ? labelName(current) : "";
    this.setTitle(current ? t("编辑标签","Edit label") : t("新建标签","New label"));
    const root=this.contentEl;
    root.empty();
    const form=root.createEl("form",{cls:"sj-label-editor"});
    const nameLabel=form.createEl("label",{text:t("标签名称","Label name")});
    const name=nameLabel.createEl("input",{attr:{type:"text",required:"",maxlength:"40",placeholder:t("例如，开源","e.g. Open source")}});
    name.value=original;
    const preview=form.createDiv({cls:"sj-label-preview"});
    let color=current?.color || LABEL_COLORS[0], icon=current?.icon || "tag";
    form.createDiv({text:t("颜色","Color")});
    const colors=form.createDiv({cls:"sj-label-colors"});
    for (const c of LABEL_COLORS) {
      const b=button(colors,c,()=>{ color=custom.value=c; draw(); },{cls:"sj-label-swatch",iconOnly:true,icon:"check"});
      b.style.setProperty("--sj-label-color",c);
      b.dataset.color=c;
    }
    const picker=colors.createEl("label",{cls:"sj-label-custom",attr:{title:t("自定义颜色","Custom color")}});
    habitIcon(picker,"pipette");
    const custom=picker.createEl("input",{attr:{type:"color","aria-label":t("自定义颜色","Custom color")}});
    custom.value=color;
    custom.oninput=()=>{color=custom.value;draw();};
    form.createDiv({text:t("图标","Icon")});
    const icons=form.createDiv({cls:"sj-label-icons"});
    for (const id of LABEL_ICONS) {
      const b=button(icons,id,()=>{icon=id;draw();},{cls:"sj-label-action",icon:id,iconOnly:true});
      b.dataset.icon=id;
    }
    const draw=()=>{
      preview.empty();
      labelChip(preview,{name:name.value.trim()||t("标签预览","Preview"),icon,color});
      for (const b of icons.children) b.setAttr("aria-pressed",String(b.dataset.icon===icon));
      for (const b of colors.querySelectorAll("button")) b.setAttr("aria-pressed",String(b.dataset.color===color));
      picker.style.setProperty("--sj-picked",LABEL_COLORS.includes(color) ? "transparent" : color);
    };
    const error=form.createDiv({cls:"sj-label-error",attr:{role:"alert"}});
    name.oninput=()=>{error.empty();draw();};
    draw();
    const foot=form.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),()=>this.create ? this.close() : this.list());
    const submit=foot.createEl("button",{text:current?t("保存","Save"):t("创建标签","Create label"),cls:"mod-cta",attr:{type:"submit"}});
    form.onsubmit=async e=>{
      e.preventDefault();
      const value=name.value.trim();
      if (!value) { error.setText(t("请输入标签名称。","Enter a label name.")); name.focus(); return; }
      const duplicate=this.visibleLabels(lib).find(l=>{
        if (l===current) return false;
        const names=l.name ? [l.name] : (LABEL_DEFAULTS[l.id] || CATEGORY_LABELS[l.id]).slice(0,2);
        return names.some(n=>labelKey(n)===labelKey(value));
      });
      if (duplicate) {
        error.setText(duplicate.legacy ? t("已有同名旧分类，可在管理标签中编辑并保存后使用。","This category exists. Edit and save it in Manage labels to use it.") : t("已有同名标签。","This label already exists."));
        name.focus(); return;
      }
      let id=current?.id || value;
      // Reusing a deleted name must not relabel older notes automatically.
      if (!current && (lib.removed.includes(id) || lib.labels.some(l=>l.id===id))) id+="-"+stamp().slice(-8);
      const next={id,icon,color};
      if (!current || current.name || original!==value) next.name=value;
      const labels=current ? lib.labels.map(l=>l===current ? next : l) : [...lib.labels,next];
      submit.disabled=true;
      try { await this.save(lib,labels,lib.removed,current ? null : id); }
      catch (err) { error.setText(err.message); }
      finally { submit.disabled=false; }
    };
    name.focus();
    name.select();
  }
}

class ItemCoverPicker extends FuzzySuggestModal {
  constructor(app,input) {
    super(app);
    this.input=input;
    this.setPlaceholder(t("搜索库内图片","Find a vault image"));
  }
  getItems() {
    return this.app.vault.getFiles().filter(file=>/\.(png|gif|jpe?g|webp|avif|bmp)$/i.test(file.path) && !hiddenPath(this.app,file.path) && !jefInternal(file.path));
  }
  getItemText(file) { return file.path; }
  onChooseItem(file) {
    if (backFile(this.app,file.path)===file) this.input.value=file.path;
  }
}

class InsightProjectForm extends Modal {
  constructor(system,row=null,afterSave=null,initialGroup="long") {
    super(system.app);
    this.system=system;
    this.initialGroup=ITEM_GROUPS.includes(initialGroup) ? initialGroup : "long";
    this.row=row;
    this.afterSave=afterSave;
  }
  onOpen() {
    const {row,app}=this;
    const today=checkinToday();
    const openedAt=row?.file.stat?.mtime;
    privacyByApp.get(app)?.popups?.add(this);
    this.setTitle(row ? t("编辑事项 · ","Edit item · ")+row.title : t("新建事项","New item"));
    this.modalEl.addClass("sj-goal-modal");
    const form=this.contentEl.createEl("form",{cls:"sj-goal-form sj-item-form"});
    const label=(host,text)=>host.createEl("label",{text});
    const groups=form.createDiv({cls:"sj-repeat-tabs",attr:{role:"group","aria-label":t("分组","Group")}});
    const groupKeys=row?.group==="life" ? STORED_ITEM_GROUPS : ITEM_GROUPS;
    const groupButtons=groupKeys.map(key=>button(groups,itemGroupLabel(key),()=>choose(key)));
    const name=row ? null : label(form,t("事项名称","Name")).createEl("input",{attr:{type:"text",required:"true"}});
    let group=row?.group || this.initialGroup;
    const labelField=new ItemLabelField(form,this.system,row?.labelIds || []);
    const dates=form.createDiv({cls:"sj-item-dates"});
    const date=(text,value)=>{
      const el=label(dates,text).createEl("input",{attr:{type:"date",min:"1900-01-01"}});
      el.value=value || "";
      return el;
    };
    const start=date(t("开始日期","Start date"),row?.start || today);
    start.required=true;
    const due=date(t("截止日期（选填）","Due date (optional)"),row?.due);
    const end=date(t("结束日期（选填）","End date (optional)"),row?.completed);
    end.max=today;
    const single=row?.group==="life" ? form.createDiv({cls:"sj-item-single sj-goal-picks"}) : null;
    if (single) {
      button(single,t("仅当天","One day"),()=>{end.value=start.value;});
      single.createSpan({text:t("填写结束日期即完成，留空可继续记录。","Set an end date to finish, or leave it open.")});
    }
    const coverBox=form.createDiv({cls:"sj-item-cover"});
    const cover=label(coverBox,t("封面（选填）","Cover (optional)")).createEl("input",{attr:{type:"text",placeholder:t("库内图片路径","Vault image path")}});
    cover.value=row?.cover || "";
    button(coverBox,t("选图","Browse"),()=>{this.picker=new ItemCoverPicker(app,cover); this.picker.open();},{icon:"image"});
    const folder=row ? null : destinationFolder(form,app,"project",PROJECTS);
    const choose=key=>{
      group=key;
      groupButtons.forEach((b,i)=>b.setAttr("aria-pressed",String(groupKeys[i]===group)));
      const life=group==="life";
      if (name) name.placeholder=group==="short" ? t("例如，期末备考","e.g. Prepare for finals") : t("例如，开发 JotElm","e.g. Build JotElm");
      due.disabled=due.parentElement.hidden=life;
      end.disabled=end.parentElement.hidden=!life && row?.status!=="已完成" && !row?.completed;
      if (single) single.hidden=!life;
      coverBox.hidden=!life && !row?.cover;
      start.max=life ? today : "";
    };
    choose(group);
    start.oninput=()=>{
      if (end.value && end.value===end.min && group==="life") end.value=start.value;
      due.min=end.min=start.value;
    };
    start.oninput();
    const foot=form.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),()=>this.close());
    const save=foot.createEl("button",{text:row ? t("保存修改","Save changes") : t("创建并打开","Create and open"),cls:"mod-cta",attr:{type:"submit"}});
    form.onsubmit=async event=>{
      event.preventDefault();
      if (save.disabled) return;
      save.disabled=true;
      try {
        const values={group,labels:labelField.value(),start:start.value,due:due.disabled ? "" : due.value,
          completed:end.disabled ? "" : end.value,cover:coverBox.hidden ? "" : cover.value.trim()};
        const {completed}=values;
        if (!validCheckinDate(values.start) || group==="life" && values.start>today ||
            [values.due,completed].some(day=>day && (!validCheckinDate(day) || day<values.start)) || completed>today)
          throw Error(t("请检查起止日期，结束日期不能晚于今天。","Check the dates. The end date cannot be in the future."));
        let file;
        if (row) {
          file=row.file;
          checkAccess(app,row.path);
          if (app.vault.getAbstractFileByPath(row.path)!==file || file.stat?.mtime!==openedAt)
            throw Error(t("事项已变动，请重新打开。","The item changed. Reopen it."));
          await app.fileManager.processFrontMatter(file,fm=>{
            checkAccess(app,file.path);
            if (file.path!==row.path || file.stat?.mtime!==openedAt) throw Error(t("事项已变动，请重新打开。","The item changed. Reopen it."));
            if (labelField.changed()) writeItemLabels(fm,values.labels);
            for (const field of ["group","start","due","cover"]) {
              if (field==="due" && group==="life" || values[field]===(row[field] || "")) continue;
              const key=itemField(fm,field);
              if (fm[key]!=null && typeof fm[key]==="object") throw Error(t("请在原文中检查属性「"+key+"」。","Check “"+key+"” in the original note."));
              fm[key]=itemPropertyValue(field,values[field]) || null;
            }
            if (!end.disabled && completed!==(row.completed || "")) setItemStatus(fm,completed ? "已完成" : "进行中",completed);
          });
        } else {
          const title=name.value.trim().replace(/\.md$/i,"").trim();
          if (!title || /[\x00-\x1f<>:"/\\|?*#\[\]^]|^[.]|[.]$/.test(title)) throw Error(t("请输入有效的事项名称。","Enter a valid item name."));
          const path=folder.prefix()+title+".md";
          checkAccess(app,path);
          if (app.vault.getAbstractFileByPath(path)) throw Error(t("已有同名笔记。","A note with this name already exists."));
          const source=await newItemSource(app,values);
          if (folder.prefix()+title+".md"!==path) throw Error(t("保存位置已变化，请重新选择文件夹。","The destination changed. Choose the folder again."));
          checkAccess(app,path);
          file=await app.vault.create(path,source);
          folder.remember(file);
        }
        this.close();
        await this.afterSave?.(file);
        if (!row) await app.workspace.getLeaf("tab").openFile(file);
      } catch(e) { report(e); save.disabled=false; }
    };
    (name || groupButtons[groupKeys.indexOf(group)]).focus();
  }
  onClose() {
    privacyByApp.get(this.app)?.popups?.delete(this);
    this.picker?.close();
    this.contentEl.empty();
  }
}

function projectStatusKey(fm) {
  return ["状态","status"].find(key => Object.hasOwn(fm,key)) ||
    Object.keys(fm).find(key => /^status$/i.test(key)) ||
    (Object.hasOwn(fm,"类型") ? "状态" : Object.hasOwn(fm,"type") ? "status" : t("状态","status"));
}

function projectTone(status) {
  return ({"进行中":"active","等待中":"waiting","暂停":"hold","已完成":"done"})[status] || "other";
}

class ProjectPanel {
  constructor(view) {
    this.view = view;
    this.app = view.app;
    this.system = view.system;
    this.positions = this.system.positions;
    this.query = "";
    this.filter = "";
    this.labelFilter = "";
    this.sequence = 0;
  }
  async mount(root,rows,today) {
    this.root = root;
    this.today = today;
    this.data = null;
    root.addClass("sj-p-workspace");
    this.rows=rows;
    if (!rows.length) {
      const invite = root.createDiv({cls:"sj-h-invite"});
      habitIcon(invite,"folder-kanban");
      const message = invite.createDiv();
      message.createEl("strong",{text:t("还没有事项","No items yet")});
      message.createDiv({text:t("新建长期主线或短期目标，也可以给笔记添加「类型: 事项」。","Create a long-term or short-term item, or set type: item on a note.")});
      habitButton(invite,t("新建事项","New item"),"plus",()=>new InsightProjectForm(this.system,null,file=>selectNewItem(this.app,file)).open(),"sj-h-primary");
      return;
    }
    const rank = status => ({"进行中":0,"等待中":1,"待开始":2,"暂停":3,"已完成":5,"已取消":6,"已归档":7})[status] ?? 4;
    for (const row of rows) row.labels=labelsFor(this.system.itemLabels,row.labelIds);
    this.rows = rows.sort((a,b)=>rank(a.status)-rank(b.status) || b.file.stat.mtime-a.file.stat.mtime || a.path.localeCompare(b.path));
    const rail = root.createDiv({cls:"sj-p-rail"});
    const controls = rail.createDiv({cls:"sj-p-controls"});
    const searchBox = controls.createDiv({cls:"sj-p-search"});
    habitIcon(searchBox,"search");
    const hint = t("搜索事项或标签","Find an item or label");
    this.search = searchBox.createEl("input",{attr:{type:"search",placeholder:hint,"aria-label":hint}});
    this.search.value = this.query;
    const filters=controls.createDiv({cls:"sj-p-filters"});
    const statuses = [...new Set(rows.map(row => row.status))];
    if (!statuses.includes(this.filter)) this.filter="";
    if (statuses.length>1) {
      const filter = filters.createEl("select",{cls:"sj-p-filter",attr:{"aria-label":t("按事项状态筛选","Filter items by status")}});
      filter.createEl("option",{text:t("全部状态","All statuses"),attr:{value:""}});
      for (const status of statuses) filter.createEl("option",{text:reportStatusLabel(status),attr:{value:status}});
      filter.value = this.filter;
      filter.onchange = () => { this.filter=filter.value; this.list().catch(report); };
    }
    const used=labelsFor(this.system.itemLabels,[...new Set(rows.flatMap(r=>r.labelIds))]);
    if (!used.some(l=>"id:"+l.id===this.labelFilter) && !(this.labelFilter==="none" && rows.some(r=>!r.labels.length))) this.labelFilter="";
    this.labelSelect=null;
    if (used.length) {
      const select=this.labelSelect=filters.createEl("select",{cls:"sj-p-filter sj-label-filter",attr:{"aria-label":t("按标签筛选","Filter by label")}});
      select.createEl("option",{text:t("全部标签","All labels"),attr:{value:""}});
      for (const l of used) select.createEl("option",{text:labelName(l),attr:{value:"id:"+l.id}});
      if (rows.some(r=>!r.labels.length)) select.createEl("option",{text:t("无标签","No labels"),attr:{value:"none"}});
      select.value=this.labelFilter;
      select.onchange=()=>{this.labelFilter=select.value; this.list().catch(report);};
    } else this.labelFilter="";
    if (!filters.childElementCount) filters.remove();
    this.listEl = rail.createDiv({cls:"sj-p-list"});
    this.detail = root.createDiv({cls:"sj-p-detail"});
    this.search.oninput = () => { this.query=this.search.value; this.list().catch(report); };
    await this.list();
  }
  async list() {
    const q = this.query.trim().toLowerCase();
    const rows = this.rows.filter(r => (!this.filter || this.filter===r.status) &&
      (!this.labelFilter || (this.labelFilter==="none" ? !r.labels.length : r.labels.some(l=>"id:"+l.id===this.labelFilter))) &&
      (!q || [r.path,r.next,itemGroupLabel(r.group),...r.labels.map(labelName)].some(value=>value.toLowerCase().includes(q))));
    const list = this.listEl;
    list.empty();
    if (!rows.length) {
      this.sequence++;
      this.detail.empty();
      this.detail.createDiv({cls:"sj-h-empty",text:t("没有符合条件的事项。","No matching items.")});
      return;
    }
    const titles=new Set(), duplicates=new Set(), buttons=new Map();
    for (const row of rows) {
      if (titles.has(row.title)) duplicates.add(row.title);
      titles.add(row.title);
    }
    const byGroup=insightGroups(rows.map(row=>({...row,section:itemSection(row)})),"section");
    if (this.pendingFile && rows.some(r=>r.file===this.pendingFile)) {
      this.file=this.pendingFile;
      this.pendingFile=null;
      this.showEnded=itemEnded(rows.find(r=>r.file===this.file));
    }
    const wanted=rows.find(r=>r.file===this.file) || rows.find(r=>r.path===this.positions.last);
    if (this.showEnded===undefined) this.showEnded=!!(wanted && itemEnded(wanted));
    const onlyEnded=byGroup.get("ended")?.length===rows.length;
    for (const key of [...STORED_ITEM_GROUPS,"ended"]) {
      const items=byGroup.get(key);
      const create=()=>new InsightProjectForm(this.system,null,file=>selectNewItem(this.app,file),key).open();
      if (!items) {
        if (ITEM_GROUPS.includes(key) && !q && !this.filter && !this.labelFilter) {
          habitButton(list,t("新建","New ")+itemGroupLabel(key),"plus",create,"sj-item-add");
        }
        continue;
      }
      const fold=key==="ended" && !onlyEnded && !q && !this.filter && !this.labelFilter;
      const label=itemGroupLabel(key);
      const header=fold ? habitButton(list,label,this.showEnded ? "chevron-down" : "chevron-right",()=>{
        this.showEnded=!this.showEnded;
        return this.list();
      },"sj-item-heading") : list.createDiv({cls:"sj-item-heading",text:label});
      header.createSpan({text:String(items.length),cls:"sj-item-count"});
      if (ITEM_GROUPS.includes(key)) {
        habitButton(header,t("新建","New ")+itemGroupLabel(key),"plus",create,"sj-h-icon",true);
      }
      if (fold) {
        header.setAttr("aria-expanded",String(this.showEnded));
        if (!this.showEnded) continue;
      }
      for (const row of items) {
        const btn=habitButton(list,row.title,null,()=>this.select(row,btn,true),"sj-p-item",true);
        btn.dataset.status=projectTone(row.status);
        const first=row.labels[0];
        const names=row.labels.map(labelName).join(t("、",", "));
        btn.title=[row.path,names].filter(Boolean).join("\n");
        if (first) labelStyle(btn,first);
        habitIcon(btn,first?.icon || (row.group==="short" ? "target" : "layers"));
        const text=btn.createSpan();
        text.createEl("strong",{text:row.title});
        const subtitle = duplicates.has(row.title) ? row.directory || t("根目录","Vault root") :
          itemEnded(row) ? (row.completed || reportStatusLabel(row.status)) :
          row.status!=="进行中" ? reportStatusLabel(row.status) :
          row.group==="life" ? [names,row.start].filter(Boolean).join(" · ") :
          row.due ? t("截止 ","Due ")+row.due : row.next ? plainExcerpt(row.next) : names;
        if (subtitle) text.createEl("small",{text:subtitle});
        buttons.set(row.file,btn);
      }
    }
    const selected=wanted && buttons.has(wanted.file) ? wanted : rows.find(r=>r.file===buttons.keys().next().value);
    const current=buttons.get(selected.file);

    if (current) {
      if (list.scrollHeight>list.clientHeight) list.scrollTop=Math.max(0,current.offsetTop-list.clientHeight/2);
      if (list.scrollWidth>list.clientWidth) list.scrollLeft=Math.max(0,current.offsetLeft-list.clientWidth/2);
    }
    await this.select(selected,current,false);
  }
  async select(row,button,explicit) {
    const token = ++this.sequence;
    const revision = this.view.revision;
    const valid = () => token===this.sequence && revision===this.view.revision && this.system.live &&
      this.view.section==="project" && row.file.path===row.path && !hiddenPath(this.app,row.path) &&
      this.app.vault.getAbstractFileByPath(row.path)===row.file;
    if (!valid()) return;
    this.file = row.file;
    this.data = null;
    this.resumeBox = null;
    for (const b of this.listEl.querySelectorAll(".sj-p-item")) b.setAttr("aria-pressed",String(b===button));
    if (explicit) this.positions.select(row.path);
    const host = this.detail;
    host.empty();
    const loading=host.createDiv({cls:"sj-h-empty",text:t("正在读取事项…","Loading item…")});
    try {
      const [raw,materials] = await Promise.all([
        this.app.vault.cachedRead(row.file),projectMaterials(this.app,row.file)
      ]);
      if (!valid()) return;
      const timeline = projectTimeline(raw);
      this.data = {row,materials,timeline};
      host.empty();
      this.render(host,row,timeline,materials);
    } catch(error) {
      if (!valid()) return;
      host.empty();
      host.createDiv({cls:"sj-h-empty",text:t("暂时无法读取事项，请刷新重试。","Could not load this item. Refresh to retry.")});
      report(error);
    } finally { loading.remove(); }
  }
  edit(row,mode) {
    checkAccess(this.app,row.path);
    const subject = {file:row.file,next:row.next,kind:"项目",group:row.group,completed:row.completed};
    new ContinueModal(this.system.plugin,mode,subject,()=>{
      if (mode==="记进展" && this.positions.places.get(row.file.path)?.path===row.file.path) {
        this.positions.places.delete(row.file.path);
        this.positions.save();
      }
      if (this.view.section==="project") this.view.refresh();
    }).open();
  }
  statusMenu(row,event) {
    this.system.menu?.hide();
    const menu=this.system.menu=new Menu();
    for (const status of ["进行中","等待中","暂停","已完成"])
      menu.addItem(item=>item.setTitle(reportStatusLabel(status)).setIcon(status===row.status ? "check" : "circle")
        .onClick(()=>this.changeStatus(row,status).catch(report)));
    menu.showAtMouseEvent(event);
  }
  async changeStatus(row,status) {
    if (status===row.status) return;
    if (status==="已完成" && row.start>checkinToday())
      throw Error(t("请选择不晚于今天的开始日期。","Set a start date no later than today."));
    checkAccess(this.app,row.path);
    if (this.app.vault.getAbstractFileByPath(row.path)!==row.file) throw Error(t("事项文件已变动。","The item file changed."));
    const cache=this.app.metadataCache.getFileCache(row.file)?.frontmatter || {};
    await this.app.fileManager.processFrontMatter(row.file,fm=>{
      checkAccess(this.app,row.file.path);
      const old=cache[projectStatusKey(cache)];
      if (fm[projectStatusKey(fm)]!==old || (old!=null && typeof old!=="string") ||
          String(fm[itemField(fm,"completed")] ?? "")!==String(cache[itemField(cache,"completed")] ?? ""))
        throw Error(t("状态已变动或格式特殊，请检查原文。","The status changed or uses a custom format. Check the original note."));
      setItemStatus(fm,status);
    });
    this.filter="";
    this.showEnded=status==="已完成";
    if (this.view.section==="project") await this.view.refresh();
  }
  render(host,row,timeline,materials) {
    const head = host.createDiv({cls:"sj-p-head"});
    const title = head.createDiv();
    const filename = habitButton(title,row.title,null,()=>this.positions.open(row.file,row.file),"sj-p-title");
    filename.title = t("打开事项原文","Open item note")+" · "+row.path;
    habitIcon(filename,"arrow-up-right");
    const life=row.group==="life", ended=itemEnded(row);
    const meta=title.createDiv({cls:"sj-item-meta"});
    meta.createSpan({text:itemGroupLabel(row.group)});
    meta.createSpan({text:row.directory || t("根目录","Vault root")});
    if (row.labels.length) {
      const labels=title.createDiv({cls:"sj-item-labels"});
      for (const l of row.labels) {
        const chip=labelChip(labels,l,()=>{
          this.labelFilter=this.labelFilter==="id:"+l.id ? "" : "id:"+l.id;
          this.labelSelect.value=this.labelFilter;
          return this.list();
        });
        chip.setAttr("aria-pressed",String(this.labelFilter==="id:"+l.id));
        chip.title=t("按标签筛选","Filter by label")+" · "+labelName(l);
      }
    }
    const controls=head.createDiv({cls:"sj-h-actions"});
    habitButton(controls,t("编辑事项","Edit item"),"pencil",()=>{
      new InsightProjectForm(this.system,row,()=>{
        this.filter=this.labelFilter=this.query="";
        this.showEnded=true;
        if (this.view.section==="project") return this.view.refresh();
      }).open();
    },"sj-h-icon",true);
    const status=habitButton(controls,reportStatusLabel(row.status),null,event=>this.statusMenu(row,event),"sj-p-status");
    status.dataset.status=projectTone(row.status);
    status.setAttr("aria-haspopup","menu");
    status.prepend(status.createSpan({cls:"sj-p-dot"}));
    habitIcon(status,"chevron-down");
    const days=new Set(timeline.filter(e=>e.when && e.when.slice(0,10)<=this.today).map(e=>e.when.slice(0,10)));
    if (life && row.status!=="待开始" && row.start && row.start<=this.today) days.add(row.start);
    if (row.completed && row.completed<=this.today) days.add(row.completed);
    const sorted=[...days].sort(), last=sorted.at(-1);
    const {start,end}=itemSpan(row,this.today,sorted[0],last);
    const summary=host.createDiv({cls:"sj-item-summary"});
    if (start) {
      const range=summary.createSpan();
      habitIcon(range,"calendar-days");
      const until = !ended && end===this.today ? t("今天","Today") : end;
      range.createSpan({text:start+(until && start!==end ? " – "+until : "")});
      if (start<=end && start<=this.today && (!ended || row.completed))
        summary.createSpan({text:t("持续 ","Span ")+reportDays(insightDays(start,end))});
    }
    if (!life && row.due && !ended) {
      const due=summary.createSpan({text:t("截止 ","Due ")+row.due});
      if (row.due<this.today) due.addClass("is-overdue");
    }
    summary.createSpan({text:t("有记录 "+days.size+" 天",reportDays(days.size)+" with entries")});
    const cover=itemImage(this.app,row.path,row.cover);
    if (cover) host.createEl("img",{cls:"sj-item-banner",attr:{src:this.app.vault.getResourcePath(cover),alt:cover.basename}});
    const next = host.createDiv({cls:life || ended ? "sj-item-log" : "sj-p-plan"});
    if (row.group==="short" && !ended && !row.next) {
      const line=next.createDiv({cls:"sj-p-line"});
      const caption=line.createSpan();
      habitIcon(caption,"flag");
      const remaining=row.due ? insightDays(this.today,row.due)-1 : null;
      const label=remaining===null ? t("短期目标","Short-term goal") : remaining===0 ? t("今天截止","Due today") :
        remaining>0 ? t("距截止还有 "+remaining+" 天",reportDays(remaining)+" left") : t("已过截止日 "+(-remaining)+" 天",reportDays(-remaining)+" overdue");
      caption.createSpan({text:label});
      habitButton(line,t("添加下一步","Add next step"),"pencil",()=>this.edit(row,"更新下一步"),"sj-p-next");
      line.addClass("sj-item-countdown");
    } else if (!life && !ended) {
      const line = next.createDiv({cls:"sj-p-line"});
      const caption = line.createSpan();
      habitIcon(caption,"arrow-right");
      caption.createSpan({text:t("下一步","Next step")});
      habitButton(line,t("更新下一步","Update next step"),"pencil",()=>this.edit(row,"更新下一步"),"sj-h-icon sj-p-next",true);
      const task = next.createDiv({cls:"sj-p-intent",text:plainExcerpt(row.next) || t("还没写下一步","No next step yet")});
      if (!row.next) task.addClass("is-empty");
    }
    const actions=next.createDiv({cls:"sj-p-actions"});
    if (life || ended) {
      habitButton(actions,life ? t("记一笔","Add entry") : t("补记进展","Log progress"),"plus",()=>this.edit(row,"记进展"),"sj-h-primary");
      this.resume=habitButton(actions,t("打开笔记","Open note"),"book-open",()=>this.continueProject(),"sj-p-progress");
    } else {
      this.resume=habitButton(actions,t("继续事项","Resume item"),"play",()=>this.continueProject(),"sj-h-primary sj-p-resume");
      habitButton(actions,t("记进展","Log progress"),"plus",()=>this.edit(row,"记进展"),"sj-p-progress");
    }
    if (!ended && row.group!=="long" && row.start<=this.today)
      habitButton(actions,life ? t("结束记录","Finish") : t("标为完成","Mark done"),"check",()=>this.changeStatus(row,"已完成"),"sj-item-finish");
    this.resumeBox=actions.createSpan({cls:"sj-p-location"});
    this.updateResume();
    const columns=host.createDiv({cls:"sj-p-columns"});
    this.timeline(columns.createDiv({cls:"sj-p-timeline"}),row,timeline);
    if (!life || Object.values(materials).some(list=>list.length))
      this.materials(columns.createDiv({cls:"sj-p-materials"}),row,materials);
    else columns.addClass("sj-item-wide");
  }

  updateResume() {
    if (!this.data || !this.resumeBox) return;
    const {row,materials,timeline} = this.data;
    const saved = this.positions.resolve(row,materials);
    this.resumeBox.empty();
    const where = saved ? saved.file.basename+" · "+t("第 "+(saved.line+1)+" 行","Line "+(saved.line+1)) :
      timeline.length ? t("最近一条进展","Latest update") : t("事项原文","Item note");
    if (saved) {
      habitIcon(this.resumeBox,"bookmark");
      this.resumeBox.createSpan({text:where});
    }
    this.resume.title = t("继续阅读 · ","Resume at · ")+where;
  }
  async continueProject() {
    const {row,materials,timeline} = this.data;
    const saved = this.positions.resolve(row,materials);
    if (saved) await this.positions.open(row.file,saved.file,saved.line);
    else await this.positions.open(row.file,row.file,timeline[0]?.line);
    this.updateResume();
  }
  timeline(parent,row,entries) {
    parent.createEl("h3",{text:t("时间线","Timeline")});
    const list = parent.createDiv({cls:"sj-p-events"});
    let shown = 0;
    const more = () => {
      for (const entry of entries.slice(shown,shown+10)) {
        const btn=habitButton(list,entry.when+" "+entry.text.slice(0,80),null,()=>
          this.positions.open(row.file,row.file,entry.line),"sj-p-event",true);
        btn.title=t("在原文中查看","View in item note");
        const when = entry.when || t("未注明日期","Undated");
        btn.createEl("time",{text:when.startsWith(this.today) ? t("今天","Today")+when.slice(10) : when});
        btn.createSpan({text:plainExcerpt(entry.text)});
        itemThumbnails(btn,this.app,row.path,entry.text);
      }
      shown += 10;
      if (shown<entries.length) {
        const b=habitButton(list,t("更早的进展","Earlier updates"),"chevron-down",()=>{ b.remove(); more(); },"sj-p-more");
      } else if (row.start) {
        const start = list.createDiv({cls:"sj-p-event sj-p-start"});
        start.createEl("time",{text:row.start});
        start.createSpan({text:t("开始","Started")});
      }
    };
    more();
    if (!entries.length && row.group!=="life") habitButton(parent,t("记录第一条进展","Log a first update"),"plus",()=>this.edit(row,"记进展"),"sj-p-more");
  }
  materials(parent,row,data) {
    parent.createEl("h3",{text:t("相关资料","Related material")});
    const groups = [
      ["tasks",t("待办","Open tasks"),"square"],
      ["notes",t("笔记","Notes"),"file-text"],
      ["questions",t("问题","Questions"),"circle-help"],
      ["attachments",t("附件","Attachments"),"paperclip"]
    ];
    let count=0;
    for (const [key,label,icon] of groups) {
      const items = data[key].filter(item=>!hiddenPath(this.app,item.file.path));
      if (!items.length) continue;
      count += items.length;
      const box = parent.createDiv({cls:"sj-p-group"});
      const head=box.createDiv({cls:"sj-p-grouphead"});
      head.createSpan({text:label});
      head.createSpan({text:String(items.length)});
      const names = new Set();
      const duplicates = new Set();
      for (const {file} of items) {
        if (names.has(file.basename)) duplicates.add(file.basename);
        names.add(file.basename);
      }
      let shown=0;
      const more = () => {
        for (const {file,line,text} of items.slice(shown,shown+5)) {
          const title=text ? plainExcerpt(text) : duplicates.has(file.basename) ? file.path :
            key==="attachments" ? file.name : file.basename;
          const btn = habitButton(box,title,icon,()=>this.positions.open(row.file,file,line),"sj-p-resource");
          btn.title=title+"\n"+file.path;
        }
        shown += 5;
        if (shown<items.length) {
          const b=habitButton(box,t("展开更多","Show more"),"chevron-down",()=>{ b.remove(); more(); },"sj-p-more");
        }
      };
      more();
    }
    if (!count) {
      const empty = parent.createDiv({cls:"sj-p-empty"});
      empty.createSpan({text:t("在其他笔记中插入 ","Link to this item from another note with ")});
      empty.createEl("code",{text:"[["+(this.app.metadataCache.fileToLinktext?.(row.file,"",true) || row.title)+"]]"});
      empty.createSpan({text:t("，这里会自动收集关联内容。"," to see it here.")});
    }
  }
}

// Both contribution calendars run Monday to Sunday, one column per week.
function activityGrid(card,start,end) {
  const pad=(new Date(start).getUTCDay()+6)%7;
  const weeks=Math.ceil((pad+insightDays(start,end))/7);
  const scroller=card.createDiv({cls:"sj-r-scroll"});
  const map=scroller.createDiv({cls:"sj-r-map"});
  map.style.setProperty("--cols",String(weeks));
  const axis=map.createDiv({cls:"sj-r-months"});
  const date=new Date(start);
  if (date.getUTCDate()>10) date.setUTCMonth(date.getUTCMonth()+1,1);
  while (date.getTime()<=insightDate(end)) {
    const col=1+Math.floor((pad+insightDays(start,insightISO(date))-1)/7);
    if (col<=weeks-1) axis.createSpan({text:reportMonthLabel(date.getUTCMonth()+1)}).style.gridColumn=String(col);
    date.setUTCMonth(date.getUTCMonth()+1,1);
  }
  const labels=map.createDiv({cls:"sj-r-days"});
  for (let i=0;i<7;i++) labels.createSpan({text:i%2 ? "" : weekdayLabel(i,true)});
  const grid=map.createDiv({cls:"sj-r-grid"});
  for (let i=0;i<pad;i++) grid.createSpan();
  return grid;
}
function activityKeys(grid,cells,active=cells.at(-1)) {
  if (!active) return;
  for (const cell of cells) cell.tabIndex=cell===active ? 0 : -1;
  grid.addEventListener("focusin",event=>{
    active.tabIndex=-1; active=event.target; active.tabIndex=0;
  });
  grid.onkeydown=event=>{
    const delta={ArrowLeft:-7,ArrowRight:7,ArrowUp:-1,ArrowDown:1}[event.key];
    if (delta) { event.preventDefault(); cells[cells.indexOf(active)+delta]?.focus(); }
  };
  const scroller=grid.parentElement.parentElement;
  if (scroller.scrollWidth>scroller.clientWidth) scroller.scrollLeft=active.offsetLeft-scroller.clientWidth*.72;
}

// Write quick entries to the selected daily note so they remain useful outside JotElm.
class QuickEntry extends Modal {
  constructor(system,day) {
    super(system.app);
    this.system=system;
    this.day=day;
  }
  onOpen() {
    privacyByApp.get(this.app)?.popups?.add(this);
    this.setTitle(t("记一笔","Add entry"));
    const form=this.contentEl.createEl("form",{cls:"sj-root sj-dialog"});
    const field=form.createEl("textarea",{attr:{rows:"4",required:"","aria-label":t("内容","Entry"),
      placeholder:t("今天有什么值得记住的事？","What would you like to remember?")}});
    const row=form.createDiv({cls:"sj-item-dates"});
    const date=row.createEl("label",{text:t("记录日期","Date")}).createEl("input",{attr:{type:"date",value:this.day,
      min:"1900-01-01",max:checkinToday(),required:""}});
    const category=row.createEl("label",{text:t("分类","Category")}).createEl("select");
    for (const key of ITEM_CATEGORIES) category.createEl("option",{text:itemCategoryLabel(key),attr:{value:key}});
    category.value="life";
    form.createEl("p",{text:t("会写入这一天日记的「随手记」。","Saves to Quick notes in this day's journal.")});
    const save=form.createEl("button",{text:t("保存","Save"),cls:"sj-primary",attr:{type:"submit"}});
    form.onsubmit=async e=>{
      e.preventDefault();
      const day=date.value, key=category.value;
      const text=field.value.trim().replace(/\s*\r?\n\s*/g," ");
      if (!text || save.disabled || !validCheckinDate(day) || day>checkinToday()) return;
      save.disabled=true;
      try {
        const clock=day===checkinToday() ? moment().format("HH:mm")+" " : "";
        const line="- "+clock+text+" #"+t(CATEGORY_LABELS[key][0],key)+" ^"+stamp();
        const {plugin}=this.system;
        await plugin.serialize(async()=>{
          const file=await plugin.dayFile(day);
          await this.app.vault.process(file,source=>{
            checkAccess(this.app,file.path);
            return appendSection(source,"随手记",line);
          });
        });
        this.close();
        new Notice(t("已记入 "+day+" 的日记","Saved in the journal for "+day),1800);
      } catch (error) { report(error); save.disabled=false; }
    };
    field.focus();
  }
  onClose() {
    privacyByApp.get(this.app)?.popups?.delete(this);
    this.contentEl.empty();
  }
}

class CheckinReportView extends ItemView {
  constructor(leaf,system) {
    super(leaf);
    this.system = system;
    const last = this.app.loadLocalStorage(REPORT_SECTION_KEY);
    this.section = REPORT_SECTIONS.some(([key])=>key===last) ? last : "note";
    this.panels = new Map();
    this.revision = 0;
    this.page = "calendar";
    this.month = system.day().slice(0,7);
    this.goalId = "";
    this.today = checkinToday();
  }
  getViewType() { return CHECKIN_REPORT; }
  getDisplayText() { return this.system.reportTitle; }
  getIcon() { return "chart-column"; }
  async onOpen() {
    this.contentEl.addClass("sj-h-report");
    await this.system.ready;
    await this.refresh();
  }
  async onClose() {
    this.revision++;
    this.panels.clear();
    this.cancelMagnetDrag?.();
    this.calendarObserver?.disconnect();
    this.contentEl.empty();
    this.contentEl.removeClass("sj-h-report");
  }
  onDayChanged(date) {
    this.month = date.slice(0,7);
    if (this.section==="checkin") this.refresh();
  }
  switchSection(key) {
    if (key===this.section || !REPORT_SECTIONS.some(([id])=>id===key)) return;
    this.section=key;
    this.app.saveLocalStorage(REPORT_SECTION_KEY,key);
    this.contentEl.scrollTop=0;
    return this.refresh();
  }
  renderReportTabs(page) {
    const nav=page.createDiv({cls:"sj-r-tabs",attr:{role:"group","aria-label":this.getDisplayText()}});
    for (const [key,,icon] of REPORT_SECTIONS) {
      const b=habitButton(nav,reportSectionLabel(key),icon,()=>this.switchSection(key),"sj-r-tab");
      b.setAttr("aria-pressed",String(key===this.section));
    }
    const actions=nav.createDiv({cls:"sj-h-actions"});
    if (this.section==="project") {
      habitButton(actions,t("新建事项","New item"),"plus",()=>new InsightProjectForm(this.system,null,file=>selectNewItem(this.app,file)).open(),"sj-h-icon",true);
      habitButton(actions,t("管理标签","Manage labels"),"tags",()=>new ItemLabelsModal(this.system).open(),"sj-h-icon",true);
    }
    habitButton(actions,this.section==="project" ? t("事项使用说明","About items") : t("统计说明","About this report"),"info",()=>insightHelp(this.app,this.section),"sj-h-icon",true);
    if (this.section!=="checkin") habitButton(actions,t("刷新报表","Refresh report"),"refresh-cw",()=>{
      this.system.index.reset();
      return this.refresh();
    },"sj-h-icon",true);
  }
  async insights(revision) {
    const host=this.contentEl, section=this.section;
    const focus=habitFocus(host);
    const top=host.scrollTop;
    if (!this.panels.has(section)) this.panels.set(section,section==="project" ? new ProjectPanel(this) : new InsightPanel(this));
    const panel=this.panels.get(section);
    const searchFocus=section==="project" && panel.search && host.ownerDocument.activeElement===panel.search ?
      [panel.search.selectionStart,panel.search.selectionEnd] : null;
    if (host.dataset.section!==section || !host.firstElementChild) {
      host.empty();
      host.dataset.section=section;
      const page=host.createDiv({cls:"sj-h-page"});
      this.renderReportTabs(page);
      page.createDiv({cls:"sj-h-empty",text:t("正在整理","Loading ")+reportSectionLabel(section)+"…"});
    }
    try {
      const rows=await this.system.index.rows(section);
      if (revision!==this.revision) return;
      host.empty();
      const page=host.createDiv({cls:"sj-h-page"});
      this.renderReportTabs(page);
      await panel.mount(page.createDiv({cls:"sj-r-content"}),rows,this.today);
      if (revision!==this.revision) return;
      host.scrollTop=top;
      if (searchFocus && panel.search?.isConnected) {
        panel.search.focus({preventScroll:true});
        panel.search.setSelectionRange(...searchFocus);
      } else restoreHabitFocus(host,focus);
    } catch (e) {
      if (revision!==this.revision) return;
      host.empty();
      const page=host.createDiv({cls:"sj-h-page"});
      this.renderReportTabs(page);
      page.createDiv({cls:"sj-h-empty",text:t("报表读取失败，请点击右上方刷新重试。","Could not load this report. Click Refresh to try again.")});
      report(e);
    }
  }

  switchPage(page) {
    if (this.page === page) return;
    this.page = page;
    this.contentEl.scrollTop = 0;
    this.refresh();
  }

  refresh() {
    const host = this.contentEl;
    const focus = habitFocus(host);
    const top = host.scrollTop;
    const today = checkinToday();
    if (today!==this.today && !this.system.selectedDate && this.month===this.today.slice(0,7)) {
      this.month=today.slice(0,7);
    }
    this.today = today;
    const revision=++this.revision;
    this.cancelMagnetDrag?.();
    this.calendarObserver?.disconnect();
    if (this.section!=="checkin") return this.insights(revision);
    host.dataset.section="checkin";
    const all = this.system.goals;
    const filter = all.find(g => g.id === this.goalId);
    if (!filter) this.goalId = "";
    const goals = filter ? [filter] : all;
    host.empty();
    const page = host.createDiv({cls:"sj-h-page"});
    this.renderReportTabs(page);
    const topbar = page.createDiv({cls:"sj-h-row sj-h-toolbar"});
    habitTabs(topbar,[["calendar",t("月历","Calendar"),"calendar-days"],["backs",t("贴纸册","Sticker journal"),"book-open"],
      ["review",t("回顾","Review"),"footprints"]],this.page,p => this.switchPage(p));
    const actions = topbar.createDiv({cls:"sj-h-actions"});
    habitButton(actions,t("管理目标","Manage goals"),"sliders-horizontal",() => this.system.manage(),"sj-h-manage");
    if (this.system.loadError) {
      page.createDiv({cls:"sj-h-empty",text:this.system.loadError.message});
      return;
    }
    if (!all.length) {
      const box = page.createDiv({cls:"sj-h-invite"});
      habitIcon(box,"sprout");
      const message = box.createDiv();
      message.createEl("strong",{text:t("从一件小事开始","Start small")});
      message.createDiv({text:t("按星期或天数安排计划，在月历上点亮贴纸。","Set a weekly or repeating schedule and check in on the calendar.")});
      habitButton(box,t("新建目标","New goal"),"plus",() => this.system.addGoal(),"sj-h-primary");
    }
    if (this.page === "calendar") this.calendar(page,goals);
    else if (this.page === "backs") this.stickerJournal(page,goals);
    else this.review(page,goals);
    host.scrollTop = top;
    restoreHabitFocus(host,focus);
  }

  picker(parent) {
    if (this.system.goals.length < 2) return;
    const select = parent.createEl("select",{cls:"sj-h-picker",attr:{"aria-label":t("筛选目标","Filter goals")}});
    select.createEl("option",{text:t("全部目标","All goals"),attr:{value:""}});
    for (const goal of this.system.goals) {
      select.createEl("option",{text:goal.name+(goal.archived ? t("（已归档）"," (archived)") : ""),attr:{value:goal.id}});
    }
    select.value = this.goalId;
    select.onchange = () => { this.goalId = select.value; this.refresh(); };
  }

  stickerJournal(page,goals) {
    const entries = goals.flatMap(goal => Object.entries(goal.backs || {}).map(([date,entry]) => ({date,goal,entry})))
      .sort((a,b) => b.date.localeCompare(a.date));
    const head = page.createDiv({cls:"sj-h-row sj-back-search"});
    const count = head.createEl("h3");
    const controls = head.createDiv({cls:"sj-h-actions"});
    this.picker(controls);
    const hint = t("搜索文字、目标或日期","Search text, goal or date");
    const search = controls.createEl("input",{attr:{type:"search",placeholder:hint,"aria-label":hint}});
    search.value = this.backQuery || "";
    const body = page.createDiv();
    const draw = () => {
      this.backQuery = search.value;
      const q = search.value.trim().toLowerCase();
      const results = q ? entries.filter(({goal,date,entry}) =>
        [goal.name,date,entry.text].some(text => text.toLowerCase().includes(q))) : entries;
      count.setText(t(results.length+" 条记录",results.length+(results.length===1 ? " entry" : " entries")));
      body.empty();
      if (!results.length) {
        const empty = body.createDiv({cls:"sj-h-empty sj-back-empty"});
        habitIcon(empty,"book-open");
        empty.createDiv({text:q ? t("没有符合条件的记录。","No matching entries.") :
          t("双击月历里的贴纸，写在背面的内容会收在这里。","Double-click a calendar sticker to write your first entry.")});
        if (!q) habitButton(empty,t("打开月历","Open calendar"),"calendar-days",() => this.switchPage("calendar"),"sj-h-reset");
        return;
      }
      const grid = body.createDiv({cls:"sj-back-grid"});
      for (const {date,goal,entry} of results.slice(0,this.backLimit || 36)) {
        const card = habitButton(grid,goal.name+" · "+date,null,() => this.system.openBack(goal,date),"sj-back-card",true);
        const header = card.createSpan({cls:"sj-back-cardhead"});
        goalMagnet(header,goal);
        const heading = header.createSpan();
        heading.createEl("strong",{text:goal.name});
        heading.createEl("time",{text:date,attr:{datetime:date}});
        if (goal.checks.includes(date)) habitIcon(header,"circle-check");
        if (entry.text.trim()) card.createSpan({cls:"sj-back-snippet",text:entry.text.trim().slice(0,350)});
        if (entry.images.length) {
          const strip = card.createSpan({cls:"sj-back-strip"});
          for (const path of entry.images.slice(0,3)) {
            const file = backFile(this.app,path);
            if (file) strip.createEl("img",{attr:{loading:"lazy",src:this.app.vault.getResourcePath(file),alt:file.basename}});
            else habitIcon(strip,"file-question");
          }
          if (entry.images.length>3) strip.createSpan({text:"+"+(entry.images.length-3)});
        }
        if (entry.notes.length) {
          const link = card.createSpan({cls:"sj-back-linked"});
          habitIcon(link,"link");
          link.createSpan({text:backFile(this.app,entry.notes[0])?.basename || t("文件已锁定或不存在","Locked or missing file")});
          if (entry.notes.length>1) link.createSpan({text:"+"+(entry.notes.length-1)});
        }
      }
      if (results.length > (this.backLimit || 36)) habitButton(body,t("加载更多","Load more"),"chevron-down",() => {
        this.backLimit = (this.backLimit || 36)+36;
        draw();
      },"sj-back-more");
    };
    search.oninput = () => { this.backLimit = 36; draw(); };
    draw();
  }

  calendar(page,goals) {
    const start = this.month + "-01";
    const first = moment(start,dayFormat);
    const count = first.daysInMonth();
    const end = habitShift(start,count-1);
    const current = this.month === this.today.slice(0,7);
    const date = this.system.day();
    const head = page.createDiv({cls:"sj-h-row sj-h-monthhead"});
    const left = head.createDiv({cls:"sj-h-actions"});
    left.createEl("h2",{text:t(this.month.slice(0,4)+" 年 "+Number(this.month.slice(5))+" 月",reportMonthLabel(Number(this.month.slice(5)))+" "+this.month.slice(0,4))});
    const shift = dir => {
      this.month = first.clone().add(dir,"months").format(dayFormat).slice(0,7);
      this.refresh();
    };
    habitArrow(left,t("上个月","Previous month"),-1,() => shift(-1),start <= "1900-01-01");
    habitArrow(left,t("下个月","Next month"),1,() => shift(1),current);
    if (!current || date !== this.today) {
      habitButton(left,t("今天","Today"),null,() => this.system.selectDay(this.today),"sj-h-reset");
    }
    this.picker(head);

    const summary = page.createDiv({cls:"sj-h-summary"});
    const stats = checkinStats(goals,start,end);
    summary.createSpan({text:current ? t("本月已完成","Done this month") : t("已完成","Done")});
    summary.createEl("b",{text:stats.done+" / "+stats.planned+t(" 次","")});
    summary.createSpan({text:t("全勤","Perfect days")});
    summary.createEl("b",{text:reportDays(stats.fullDays)});
    summary.createSpan({text:current ? t("月内连续","Streak this month") : t("月末连续","Month-end streak")});
    summary.createEl("b",{text:reportDays(stats.current)});
    summary.title = t("仅统计截至今天的计划。计划日完成任一项即延续，休息日跳过。","Includes plans through today. Complete any goal on a scheduled day to keep the streak. Rest days are skipped.");

    const calendar = page.createDiv({cls:"sj-h-calendar"});
    const names = calendar.createDiv({cls:"sj-h-weeks"});
    for (let i=0;i<7;i++) names.createSpan({text:weekdayLabel(i)});
    const grid = calendar.createDiv({cls:"sj-h-dates"});
    const pad = first.isoWeekday()-1;
    const total = Math.ceil((pad+count)/7)*7;
    const boards = [];
    const items = [];
    let chosen;
    for (let i=0; i<total; i++) {
      const d = habitShift(start,i-pad);
      const number = String(Number(d.slice(8)));
      if (i<pad || i>=count+pad) {
        grid.createSpan({cls:"sj-h-outside",text:number});
        continue;
      }
      const future = d > this.today;
      const planned = goals.filter(goal => checkinDue(goal,d));
      const done = future ? [] : planned.filter(goal => goal.checks.includes(d));
      const text = !planned.length ? t("无计划","Nothing scheduled") : future ?
        t("计划 "+planned.length+" 项",planned.length+" scheduled") :
        t("已完成 "+done.length+" / "+planned.length+" 项",done.length+" / "+planned.length+" done");
      const label = d+" · "+text;
      const cell = grid.createDiv({cls:"sj-m-day"});
      cell.dataset.date = d;
      const tile = habitButton(cell,label,null,() => this.system.openDay(d),"sj-h-date",true);
      if (future) cell.addClass("is-upcoming");
      tile.dataset.date = d;
      tile.setAttr("aria-pressed",String(d === date));
      if (d === this.today) tile.setAttr("aria-current","date");
      if (d === date) chosen = tile;
      items.push(tile);
      const top = tile.createSpan({cls:"sj-h-daynum"});
      top.createSpan({text:number});
      if (planned.length) {
        if (future) top.createEl("small",{text:t(planned.length+" 项",String(planned.length))});
        else if (done.length === planned.length) habitIcon(top,"check");
        else top.createEl("small",{text:done.length+"/"+planned.length});
        boards.push(createMagnetBoard(cell,planned,d,Math.floor(i/7),this));
        tile.title = label+"\n"+planned.map(g => (done.includes(g) ? "✓ " : "○ ")+g.name).join("\n");
      }
    }
    habitKeyGrid(grid,items,7,chosen || items.at(-1));
    if (boards.length) {
      let width = 0;
      const arrange = () => {
        if (!grid.isConnected || grid.clientWidth===width) return;
        width = grid.clientWidth;
        magnetLayout(boards);
      };
      arrange();
      // Measure the viewport, not the grid whose height the layout changes.
      const win = grid.ownerDocument.defaultView;
      this.calendarObserver = new win.ResizeObserver(() => {
        if (width!==grid.clientWidth) win.requestAnimationFrame(arrange);
      });
      this.calendarObserver.observe(this.contentEl);
    }
    const legend = page.createDiv({cls:"sj-h-key"});
    legend.createSpan({cls:"sj-h-tip",text:t("点日期看清单 · 单击打卡 · 双击翻面 · 拖动改期 · 右键更多","Click a date for its list · Click to check in · Double-click to flip · Drag to move · Right-click for more")});
    legend.createSpan({text:t("灰色待完成 · 彩色已打卡","Gray means pending · Color means done")});
    if (this.system.goals.length) this.calendarKey(page,start,end);
  }

  calendarKey(page,start,end) {
    const head = page.createDiv({cls:"sj-h-row sj-m-key-head"});
    head.createEl("h3",{text:t("我的冰箱贴","My stickers")});
    if (this.goalId) habitButton(head,t("清除筛选","Clear filter"),"x",() => { this.goalId=""; this.refresh(); });
    else habitButton(head,t("添加目标","Add goal"),"plus",() => this.system.addGoal(),"sj-h-add");
    const rows = this.system.goals.map(g => {
      const s = checkinStats([g],start,end);
      return {g,s};
    }).filter(({g,s}) => !g.archived || s.planned || g.id===this.goalId);
    const list = page.createDiv({cls:"sj-m-key"});
    for (const {g,s} of rows) {
      const label = g.name+" · "+s.done+" / "+s.planned+t(" 次 · "," · ")+(this.goalId===g.id ? t("取消筛选","Clear filter") : t("只看此目标","Show only this goal"));
      const row = habitButton(list,label,null,() => {
        this.goalId = this.goalId===g.id ? "" : g.id;
        this.refresh();
      },"sj-m-pair",true);
      row.setAttr("aria-pressed",String(this.goalId===g.id));
      const title = row.createSpan({cls:"sj-m-key-name"});
      goalMagnet(title,g);
      title.createSpan({text:g.name+(g.archived ? t(" · 已归档"," · Archived") : "")});
    }
    if (!rows.length) list.createDiv({cls:"sj-h-empty",text:t("这段时间没有计划中的目标。","No goals scheduled for this period.")});
  }

  earliestDay(goals,today) {
    let earliest = today;
    for (const g of goals) {
      if (g.start < earliest) earliest = g.start;
      for (const [d,added] of Object.entries(g.dayOverrides || {})) if (added && d < earliest) earliest = d;
    }
    return earliest;
  }

  review(page,goals) {
    if (!goals.length) return;
    const all=this.system.goals.slice().sort((a,b)=>Number(a.archived)-Number(b.archived));
    this.collection(page,all);
    const section=page.createDiv({cls:"sj-h-footprints"});
    const head=section.createDiv({cls:"sj-h-row"});
    head.createEl("h3",{text:t("习惯足迹","Habit activity")});
    const controls=head.createDiv({cls:"sj-h-actions"});
    this.picker(controls);
    const period=controls.createEl("select",{cls:"sj-h-foot-period",attr:{"aria-label":t("足迹时段","Activity period")}});
    period.createEl("option",{text:t("近 52 周","Last 52 weeks"),attr:{value:""}});
    const earliest=Number(this.earliestDay(all,this.today).slice(0,4));
    for (let y=Number(this.today.slice(0,4));y>=earliest;y--) {
      period.createEl("option",{text:y+t(" 年",""),attr:{value:String(y)}});
    }
    if (this.footYear && Number(this.footYear)<earliest) this.footYear="";
    period.value=this.footYear || "";
    period.onchange=()=>{this.footYear=period.value;this.refresh();};
    const start=this.footYear ? this.footYear+"-01-01" : habitShift(this.today,-363);
    const end=this.footYear ? this.footYear+"-12-31" : this.today;
    const labels={
      done:t("已打卡","Done"),missed:t("未打卡","Missed"),
      rest:t("休息","Rest"),pending:t("待打卡","Due today"),back:t("有记录","Journal entry")
    };
    const key=section.createDiv({cls:"sj-h-foot-key"});
    for (const [state,label] of Object.entries(labels)) {
      const item=key.createSpan();
      item.createEl("i").dataset.state=state;
      item.createSpan({text:label});
    }
    const filtered=this.goalId ? goals : all;
    const limit=this.footLimit || 5;
    for (const goal of filtered.slice(0,limit)) this.footprint(section,goal,start,end,labels);
    if (filtered.length>limit) {
      habitButton(section,t("更多习惯","More habits")+" ("+(filtered.length-limit)+")","chevron-down",()=>{
        this.footLimit=limit+5;
        this.refresh();
      },"sj-h-foot-more");
    }
  }

  collection(page,goals) {
    const wall=page.createDiv({cls:"sj-h-wall"});
    const head=wall.createDiv({cls:"sj-h-row"});
    head.createEl("h3",{text:t("冰箱贴收藏墙","Sticker collection")});
    const actions=head.createDiv({cls:"sj-h-actions"});
    let earned=0;
    for (const g of goals) earned+=MAGNET_FINISHES.filter(f=>f.at<=unlockedAt(g)).length;
    const total=earned+" / "+(goals.length*MAGNET_FINISHES.length);
    actions.createSpan({text:t("已解锁 "+total+" 款",total+" finishes unlocked")});
    if (goals.length>8) {
      habitButton(actions,this.wallExpanded?t("收起","Show less"):t("全部 "+goals.length+" 枚","All "+goals.length),
        this.wallExpanded?"chevron-up":"chevron-down",()=>{this.wallExpanded=!this.wallExpanded;this.refresh();},"sj-h-reset");
    }
    const shelf=wall.createDiv({cls:"sj-h-shelf"});
    for (const goal of this.wallExpanded ? goals : goals.slice(0,8)) {
      const count=checkinCount(goal,this.today);
      const current=visibleFinish(goal);
      const finish=unlockedAt(goal) ? finishLabel(current) : t("未解锁","Locked");
      const status=finish+" · "+t(count+" 天",insightNumber(count));
      const label=goal.name+(goal.archived ? t("（已归档）"," (archived)") : "");
      const title=label+" · "+finish+" · "+t(count+" 天 · 查看外观",reportCount(count,"check-in")+" · View finishes");
      const btn=habitButton(shelf,title,null,
        ()=>this.system.showFinishes(goal.id),"sj-h-collect",true);
      if (!unlockedAt(goal)) btn.addClass("is-locked");
      goalMagnet(btn,goal);
      btn.createSpan({cls:"sj-h-collect-name",text:label});
      btn.createSpan({cls:"sj-h-collect-status",text:status});
    }
  }

  footprint(section,goal,start,end,labels) {
    const stats=checkinStats([goal],start,end);
    const card=section.createDiv({cls:"sj-h-footprint sj-r-panel"});
    const head=card.createDiv({cls:"sj-h-row"});
    const name=head.createDiv({cls:"sj-h-foot-name"});
    goalMagnet(name,goal);
    name.createEl("strong",{text:goal.name});
    if (goal.archived) name.createSpan({text:t("已归档","Archived")});
    const summary=head.createDiv({cls:"sj-h-foot-summary"});
    if (stats.planned) {
      summary.createSpan({text:t("已打卡 ","Done ")+stats.done+" / "+stats.planned});
      summary.createSpan({text:t("完成率 ","Completion ")+habitPercent(stats)});
      if (end>=this.today && !goal.archived) {
        summary.createSpan({text:t("本期连续 "+stats.current+" 次","Period streak "+stats.current),
          attr:{title:t("本期连续打卡次数，跳过休息日","Current streak in this period, excluding rest days")}});
      }
      summary.createSpan({text:t("最长连续 "+stats.best+" 次","Best streak "+stats.best)});
    } else summary.createSpan({text:t("本期没有计划","No check-ins scheduled")});
    const grid=activityGrid(card,start,end);
    const cells=[];
    let chosen;
    for (const d of stats.days) {
      const entry=goal.backs?.[d.date];
      const state=d.done ? "done" : !d.planned ? "rest" : d.date===this.today ? "pending" : "missed";
      const label=goal.name+" · "+d.date+" · "+labels[state]+(entry?" · "+labels.back:"");
      const action=entry?t(" · 查看记录"," · Read entry"):d.planned?t(" · 写下记录"," · Add entry"):"";
      const tile=grid.createEl("button",{cls:"sj-h-button sj-r-day sj-h-footday",
        attr:{type:"button",title:label+action,"aria-label":label}});
      tile.dataset.date=d.date;
      tile.dataset.state=state;
      if (entry) tile.addClass("has-back");
      if (d.date===this.today) tile.setAttr("aria-current","date");
      if (d.planned || entry) {
        tile.onclick=()=>this.system.openBack(goal,d.date);
        chosen=tile;
      } else {
        tile.setAttr("aria-disabled","true");
        if (d.date<goal.start) tile.addClass("is-before");
      }
      cells.push(tile);
    }
    const days=insightDays(start,end);
    for (let i=stats.days.length;i<days;i++) grid.createSpan({cls:"sj-r-future"});
    activityKeys(grid,cells,chosen);
  }
}

// Date details are transient. The calendar remains the primary check-in surface.
class CheckinDayModal extends Modal {
  constructor(system,date) {
    super(system.app);
    this.system = system;
    this.date = date;
  }
  onOpen() {
    this.modalEl.addClass("sj-day-modal");
    this.refresh();
  }
  onClose() {
    if (this.system.dayModal === this) this.system.dayModal = null;
    this.contentEl.empty();
  }
  refresh() {
    const {system,date,contentEl:body} = this;
    if (system.dayModal !== this) return;
    const today = checkinToday();
    const future = date > today;
    const planned = system.goals.filter(goal => checkinDue(goal,date));
    const done = planned.filter(goal => goal.checks.includes(date)).length;
    const scroll = body.scrollTop;
    const focus = habitFocus(body);
    body.empty();
    this.setTitle(date + " · " + (date === today ? t("今天","Today") : weekdayLabel(moment(date,dayFormat).isoWeekday()-1)));
    if (!planned.length) {
      body.createDiv({cls:"sj-h-empty",text:t("当天没有打卡计划。","No check-ins scheduled for this day.")});
      return;
    }
    body.createDiv({cls:"sj-day-count",text:future ? t("计划 "+planned.length+" 项",planned.length+" scheduled") :
      t("已完成 ","Completed ")+done+" / "+planned.length});
    for (const goal of planned) {
      const checked = goal.checks.includes(date);
      const action = future ? t("尚未到期","Upcoming") : checked ? t("取消打卡","Undo check-in") :
        date < today ? t("补打卡","Log past check-in") : t("打卡","Check in");
      const row = body.createDiv({cls:"sj-back-task"});
      const task = habitButton(row,goal.name+" · "+action,null,event => {
        if (event.detail <= 1) return system.markGoal(goal,date,this);
      },"sj-h-task",true);
      task.disabled = future;
      task.setAttr("aria-pressed",String(checked));
      goalMagnet(task,goal);
      task.createEl("b",{text:goal.name});
      if (!future) {
        const check = task.createSpan({cls:"sj-h-check"});
        if (checked) habitIcon(check,"check");
      }
      const hasBack = !!goal.backs?.[date];
      habitButton(row,goal.name+" · "+(hasBack ? t("查看背面","View entry") : t("翻到背面","Write on back")),
        hasBack ? "notebook-text" : "square-pen",() => system.openBack(goal,date),
        "sj-h-icon sj-back-open"+(hasBack ? " has-back" : ""),true);
    }
    if (!future) {
      const footer = body.createDiv({cls:"sj-day-footer"});
      const write = habitButton(footer,t("写入当日日记","Write to daily note"),"notebook-pen",() => system.writeDay(date));
      write.title = t("更新 "+date+" 日记中的打卡摘要。","Update the check-in summary in the daily note for "+date+".");
    }
    body.scrollTop = scroll;
    restoreHabitFocus(body,focus);
  }
}

class JournalHistory extends ItemView {
  constructor(leaf,system) {
    super(leaf);
    this.system = system;
    this.plugin = system.plugin;
    this.mode = "问题";
    this.query = "";
    this.limit = 20;
  }
  getViewType() { return HISTORY_VIEW; }
  getDisplayText() { return t("问题与事项","Questions and items"); }
  getIcon() { return "layers"; }
  async onOpen() {
    this.plugin.panels.add(this);
    this.renderLanguage();
  }
  renderLanguage() {
    const searchValue = this.search?.value ?? this.query;
    const scroll = this.contentEl.scrollTop;
    this.contentEl.addClass("sj-history-view");
    this.contentEl.empty();
    const root = this.root = this.contentEl.createDiv({cls:"sj-root sj-history"});
    const header = root.createDiv({cls:"sj-history-bar"});
    const modes = header.createEl("nav",{cls:"sj-history-modes",attr:{"aria-label":this.getDisplayText()}});
    this.modeButtons = new Map();
    for (const [mode,label,icon] of [["问题",t("问题","Questions"),"lightbulb"],["项目",t("事项","Items"),"layers"]]) {
      this.modeButtons.set(mode,button(modes,label,() => {
        this.mode = mode;
        this.query = "";
        this.search.value = "";
        this.limit = 20;
        this.refresh();
      },{cls:"sj-mode",icon}));
    }
    this.contextButton = button(header,t("新建问题","New question"),() => new QuestionModal(this.plugin).open(),{icon:"plus"});
    const searchWrap = root.createDiv({cls:"sj-search"});
    setIcon(searchWrap.createSpan(),"search");
    this.search = searchWrap.createEl("input",{attr:{type:"search"}});
    this.search.oninput = () => { this.query = this.search.value.trim().toLocaleLowerCase(); this.limit = 20; this.refresh(); };
    this.feed = root.createDiv({cls:"sj-feed"});
    this.search.value=searchValue;
    this.refresh();
    this.contentEl.scrollTop=scroll;
  }
  async onClose() {
    this.plugin.panels.delete(this);
    this.feed = null;
    this.contentEl.removeClass("sj-history-view");
    this.contentEl.empty();
  }
  refresh() {
    if (!this.feed) return;
    this.feed.empty();
    for (const [mode,b] of this.modeButtons) b.setAttr("aria-pressed",String(this.mode === mode));
    this.contextButton.hidden = this.mode !== "问题";
    const hint = this.mode === "问题" ? t("搜索问题正文","Search questions") : t("搜索事项正文","Search items");
    this.search.placeholder = hint;
    this.search.setAttr("aria-label",hint);
    const pages = [...this.plugin.contexts.values()].filter(p => p.kind === this.mode &&
      [p.file.basename,p.text].some(text => text.toLocaleLowerCase().includes(this.query)));
    pages.sort((a,b) => b.file.stat.mtime - a.file.stat.mtime);
    if (!pages.length) this.feed.createEl("p",{cls:"sj-empty",text:this.query ? t("没有找到匹配的页面。","No matching pages.") :
      this.mode === "问题" ? t("还没有问题，可以新建一个问题页。","Create a question to start your list.") : t("类型为「事项」或「项目」的笔记会自动汇集到这里。","Notes with type set to item or project appear here.")});
    for (const page of pages.slice(0,this.limit)) {
      const card = this.feed.createEl("article",{cls:"sj-page-card"});
      button(card,page.file.basename,() => this.plugin.app.workspace.getLeaf("tab").openFile(page.file),{cls:"sj-page-title"});
      const project = page.kind === "项目";
      if (page.latest) card.createEl("p",{cls:"sj-page-excerpt",text:(project ? t("上次进展　","Last update · ") : t("最近判断　","Latest assessment · ")) + plainExcerpt(page.latest)});
      if (project && page.group!=="life" && page.next) card.createEl("p",{cls:"sj-next",text:t("下一步　","Next step · ") + page.next});
      const actions = card.createDiv({cls:"sj-actions"});
      const action = project ? "记进展" : "补判断";
      button(actions,page.group==="life" ? t("记一笔","Add entry") : actionLabel(action),() => new ContinueModal(this.plugin,action,page).open(),{icon:"pencil"});
      if (project && page.group!=="life") button(actions,actionLabel("更新下一步"),() => new ContinueModal(this.plugin,"更新下一步",page).open(),{icon:"arrow-right"});
    }
    if (pages.length > this.limit) button(this.feed,t("查看更多","Show more"),() => { this.limit += 20; this.refresh(); },{cls:"sj-more"});
  }
}

const BROWSER_SETTINGS = "roadmap-journal:folder-browser";
const FILTERS = {
  get all() { return t("全部","All"); },
  get pinned() { return t("已置顶","Pinned"); },
  get tagged() { return t("有标签","Tagged"); },
  get untagged() { return t("无标签","Untagged"); }
};
const SORTS = {
  get modified() { return t("最近更新","Recent edits"); },
  get oldest() { return t("最早更新","Oldest edits"); },
  get created() { return t("最新创建","Newest notes"); },
  get first() { return t("最早创建","Oldest notes"); },
  get title() { return t("标题 A → Z","Title A → Z"); },
  get reverse() { return t("标题 Z → A","Title Z → A"); }
};
const VIEWS = {
  get cards() { return t("摘要卡片","Cards"); },
  get compact() { return t("紧凑列表","Compact"); }
};
const zhFileCollator = new Intl.Collator("zh-CN", {numeric:true,sensitivity:"base"});
const enFileCollator = new Intl.Collator("en", {numeric:true,sensitivity:"base"});
const fileCollator = {compare:(a,b) => (uiEnglish ? enFileCollator : zhFileCollator).compare(a,b)};
const browserNoteCount = (n,total=n) => n + t(" 篇笔记",total===1 ? " note" : " notes");
const PAGE_SIZE = 60;

function folderNotes(folder, recursive) {
  const pending = [folder];
  const notes = [];
  while (pending.length) {
    for (const child of pending.pop().children) {
      if (child instanceof TFolder) {
        if (recursive) pending.push(child);
      } else if (child instanceof TFile && child.extension.toLowerCase() === "md") {
        notes.push(child);
      }
    }
  }
  return notes;
}

function compareNotes(a, b, sort) {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const titles = () => fileCollator.compare(a.file.basename,b.file.basename) ||
    fileCollator.compare(a.file.path,b.file.path);
  switch (sort) {
    case "oldest": return a.file.stat.mtime - b.file.stat.mtime || titles();
    case "created": return b.file.stat.ctime - a.file.stat.ctime || titles();
    case "first": return a.file.stat.ctime - b.file.stat.ctime || titles();
    case "title": return titles();
    case "reverse": return -titles();
    default: return b.file.stat.mtime - a.file.stat.mtime || titles();
  }
}

// Strip markup for display only. Search the original Markdown as well, including URLs.
function noteSummary(text, title) {
  const body = text
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/,"")
    .replace(/^\s*#\s+([^\n]+)\n?/, (heading,name) => name.trim() === title ? "" : heading);
  return plainExcerpt(body
    .replace(/^(?:\x60{3,}|~{3,})(?:roadmap-journal|dataview(?:js)?|base|query)\b[^\n]*\n[\s\S]*?^(?:\x60{3,}|~{3,})[ \t]*$/gm,"")
    .replace(/%%[\s\S]*?%%|<!--[\s\S]*?-->/g," ")
    .replace(/^ *(?:#{1,6} +|> *|[-*+] +(?:\[[ xX]\] *)?|\x60{3,}.*$|~{3,}.*$)/gm,"")
    .replace(/\s\^[\w-]+(?=\s*$)/gm,"")
    .replace(/!?\[([^\]\n]*)\]\([^)]+\)/g,"$1")
    .replace(/(\*\*|~~|\x60)/g,""));
}

function matchSummary(text, terms) {
  const lower = text.toLocaleLowerCase();
  const offset = terms.map(t => lower.indexOf(t)).find(n => n >= 0) || 0;
  const start = Math.max(0,offset-24);
  return (start ? "…" : "") + text.slice(start,start+260);
}

function listedDate(ms, now) {
  const date = moment(ms);
  if (date.isSame(now,"day")) return date.format("HH:mm");
  return date.format(date.isSame(now,"year") ? t("M月D日","M/D") : "YYYY/M/D");
}

function notePath(folder,name) {
  return folder.isRoot() ? name : folder.path + "/" + name;
}

function checkNote(app,file,path = file.path) {
  checkAccess(app,path);
  if (!(file instanceof TFile) || file.extension.toLowerCase() !== "md" ||
      file.path !== path || app.vault.getAbstractFileByPath(path) !== file) {
    throw Error(t("笔记已移动或不存在，请重新选择：","This note has moved or no longer exists. Select it again. ") + path);
  }
}

async function ensureAvailable(vault,path) {
  if (vault.getAbstractFileByPath(path) || await vault.adapter.exists(path)) {
    throw Error(t("已有同名文件，请换个名字或文件夹：","A file with this name already exists. Choose a different name or folder. ") + path);
  }
}

class RenameNote extends Modal {
  constructor(app,file) {
    super(app);
    this.file = file;
    this.path = file.path;
  }
  onOpen() {
    this.setTitle(t("重命名笔记","Rename note"));
    const form = this.contentEl.createEl("form",{cls:"sj-b-dialog"});
    const input = form.createEl("input",{type:"text",attr:{"aria-label":t("笔记名称","Note name"),required:"true"}});
    input.value = this.file.basename;
    form.createDiv({cls:"sj-b-hint",text:t("保存在原文件夹，扩展名保留为 .md","The note stays in its current folder and keeps its .md extension.")});
    const foot = form.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),() => this.close());
    const save = foot.createEl("button",{text:t("重命名","Rename"),cls:"mod-cta",attr:{type:"submit"}});
    form.onsubmit = async e => {
      e.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try {
        const name = input.value.trim().replace(/\.md$/i,"").trim();
        if (!name || /[\x00-\x1f<>:"/\\|?*]|^[.]|[.]$/.test(name) ||
            /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
          throw Error(t("请输入有效的笔记名称，不能包含路径或特殊文件名字符","Enter a note name without a path or special filename characters."));
        }
        checkNote(this.app,this.file,this.path);
        const next = notePath(this.file.parent,name + "." + this.file.extension);
        if (next !== this.path) {
          await ensureAvailable(this.app.vault,next);
          checkNote(this.app,this.file,this.path);
          await this.app.fileManager.renameFile(this.file,next);
        }
        this.close();
      } catch (err) { report(err); save.disabled = false; }
    };
    input.focus();
    input.select();
  }
  onClose() { this.contentEl.empty(); }
}

class MoveNotes extends FuzzySuggestModal {
  constructor(browser,files) {
    super(browser.app);
    this.browser = browser;
    this.files = files;
    this.setPlaceholder(t("把 ","Move ")+browserNoteCount(files.length)+t("移动到…"," to…"));
  }
  getItems() {
    return this.app.vault.getAllFolders(true).filter(folder => !hiddenPath(this.app,folder.path) && this.files.some(file => file.parent !== folder));
  }
  getItemText(folder) { return folder.isRoot() ? t("/  根目录","/  Vault root") : folder.path; }
  onChooseItem(folder) {
    this.browser.moveNotes(this.files,folder).catch(report);
  }
}

class TrashNotes extends Modal {
  constructor(browser,files) {
    super(browser.app);
    this.browser = browser;
    this.targets = files.map(file => ({file,path:file.path}));
  }
  onOpen() {
    const count = this.targets.length;
    this.setTitle(count === 1 ? t("删除这篇笔记？","Delete this note?") : t("删除这 "+count+" 篇笔记？","Delete "+count+" notes?"));
    const body = this.contentEl.createDiv({cls:"sj-b-dialog"});
    const paths = body.createDiv({cls:"sj-b-paths"});
    for (const {path} of this.targets) paths.createDiv({text:path});
    body.createDiv({cls:"sj-b-hint",text:t("笔记会移到当前仓库的 .trash 文件夹，可从那里找回。","You can recover deleted notes from the .trash folder in this vault.")});
    const foot = body.createDiv({cls:"modal-button-container"});
    const cancel = button(foot,t("取消","Cancel"),() => this.close());
    const remove = button(foot,t("移到回收站","Move to trash"),async () => {
      for (const {file,path} of this.targets) checkNote(this.app,file,path);
      this.close();
      await this.browser.runBatch(this.targets,t("移到回收站"," to the trash"),({file}) => this.app.vault.trash(file,false));
    },{cls:"mod-warning"});
    remove.setAttr("aria-label",t("确认移到回收站","Confirm move to trash"));
    cancel.focus();
  }
  onClose() { this.contentEl.empty(); }
}

class FolderBrowser extends Component {
  constructor(plugin) {
    super();
    this.plugin = plugin;
    this.app = plugin.app;
    this.filter = "all";
    this.query = "";
    this.limit = PAGE_SIZE;
    this.revision = 0;
    this.content = new Map();
    this.cards = new Map();
    this.selected = new Set();
    this.operating = false;
    const saved = this.app.loadLocalStorage(BROWSER_SETTINGS) || {};
    this.options = {
      enabled: saved.enabled !== false,
      view: Object.hasOwn(VIEWS,saved.view) ? saved.view : "cards",
      sort: Object.hasOwn(SORTS,saved.sort) ? saved.sort : "modified",
      recursive: saved.recursive !== false,
      foldersOnly: saved.foldersOnly !== false,
      width: Number.isFinite(saved.width) ? saved.width : 332
    };
    this.pins = new Set(Array.isArray(saved.pins) ? saved.pins : []);
    this.previousPath = saved.folder || "";
    this.restore = Boolean(saved.open || this.previousPath);
    this.collapsed = !saved.open;
    this.scrollTop = 0;
  }

  persist() {
    this.app.saveLocalStorage(BROWSER_SETTINGS,{
      ...this.options, pins:[...this.pins], folder:this.previousPath, open:Boolean(this.folder && !this.collapsed)
    });
  }

  setEnabled(enabled) {
    if (this.options.enabled === enabled) return;
    this.options.enabled = enabled;
    if (!enabled) this.teardown();
    this.persist();
  }

  onload() {
    const {workspace,vault,metadataCache} = this.app;
    localizedCommand(this.plugin,{
      id:"folder-browser", name:() => t("打开或收起文件夹笔记列表","Toggle folder note list"),
      checkCallback:checking => {
        if (!this.options.enabled) return false;
        if (checking) return true;
        if (this.folder) {
          if (this.collapsed) this.open(this.folder);
          else this.collapse();
        } else {
          const last = this.previousPath && vault.getAbstractFileByPath(this.previousPath);
          this.open(last instanceof TFolder ? last : workspace.getActiveFile()?.parent || vault.getRoot());
        }
        return true;
      }
    });
    this.registerEvent(workspace.on("file-menu",(menu,file) => {
      if (this.options.enabled && file instanceof TFolder) menu.addItem(item => item.setTitle(t("在中栏查看笔记","Show notes in middle pane"))
        .setIcon("panel-left-open").onClick(() => this.open(file)));
    }));
    this.registerDomEvent(document,"click",e => this.onFolderClick(e),{capture:true});
    this.registerDomEvent(document,"pointerdown",e => {
      if (this.menu && !this.menu.hidden && !this.menu.contains(e.target) && !this.more.contains(e.target)) this.hideMenu();
    },{capture:true});
    this.registerEvent(workspace.on("file-open",file => this.highlightFile(file,true)));
    this.registerEvent(workspace.on("layout-change",() => {
      if (this.folder) {
        this.placePanel();
        this.highlightFolder();
      }
    }));
    for (const event of ["create","modify","delete","rename"]) {
      this.registerEvent(vault.on(event,(file,oldPath) => this.fileChanged(event,file,oldPath)));
    }
    this.registerEvent(metadataCache.on("changed",file => {
      if (this.includes(file.path)) this.schedule(false,80);
    }));
    this.registerEvent(metadataCache.on("resolved",() => {
      if (this.folder) this.schedule(false,80);
    }));
    this.registerInterval(window.setInterval(() => {
      if (this.folder && this.lastDay !== moment().format(dayFormat)) this.schedule();
    },60000));
    workspace.onLayoutReady(() => {
      if (!this.plugin.live || !this.options.enabled || !this.restore || this.folder) return;
      const folder = vault.getAbstractFileByPath(this.previousPath);
      if (folder instanceof TFolder && !hiddenPath(this.app,folder.path)) this.open(folder,this.collapsed);
    });
  }

  onunload() {
    this.teardown();
  }

  privacyChanged() {
    if (!this.folder) return;
    if (hiddenPath(this.app,this.folder.path)) return this.close();
    this.revision++;
    this.actionsMenu?.hide();
    this.content.clear();
    this.cards.clear();
    this.clearSelection();
    this.list.empty();
    this.clearFilters();
    this.count.setText(t("正在读取笔记…","Loading notes…"));
    this.schedule(true);
  }
  onFolderClick(e) {
    if (!this.options.enabled || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const row = e.target.closest?.('.workspace-leaf-content[data-type="file-explorer"] .nav-folder-title[data-path]');
    if (!row || e.target.closest("input,textarea,[contenteditable=true],button,.collapse-icon,.nav-folder-collapse-indicator")) return;
    const folder = this.app.vault.getAbstractFileByPath(row.dataset.path);
    if (folder instanceof TFolder) this.open(folder);
  }

  open(folder, collapsed = false) {
    // Unlock callbacks and menus can outlive the preference that opened them.
    if (!this.options.enabled) return;
    const locked=hiddenPath(this.app,folder.path);
    if (locked) return this.plugin.privacy.request(locked,"unlock",()=>this.open(folder,collapsed));
    if (!this.panel) this.build();
    const switched = folder !== this.folder;
    const resuming = this.collapsed && !collapsed && !switched;
    this.folder = folder;
    this.previousPath = folder.path;
    this.collapsed = collapsed;
    if (!this.placePanel()) {
      this.close();
      new Notice(t("请在 Obsidian 主窗口中打开笔记列表","Open the note list in the main Obsidian window."));
      return;
    }
    this.actionsMenu?.hide();
    this.hideMenu();
    this.highlightFolder();
    if (switched) {
      this.scrollTop = 0;
      this.clearSelection();
      this.clearFilters();
      this.content.clear();
      this.cards.clear();
      this.list.empty();
      this.chips.empty();
      this.count.setText(t("正在读取笔记…","Loading notes…"));
    }
    if (resuming) this.list.scrollTop = this.scrollTop;
    this.persist();
    this.schedule(switched);
  }

  // Keep the rendered list and filter controls alive while reading in the editor.
  collapse() {
    if (!this.folder || this.collapsed) return;
    this.clearSelection();
    this.scrollTop = this.list.scrollTop;
    this.collapsed = true;
    this.revision++;
    this.afterSearch = null;
    clearTimeout(this.refreshTimer);
    this.actionsMenu?.hide();
    this.hideMenu();
    this.placePanel();
    this.highlightFolder();
    this.persist();
  }

  close() {
    this.teardown();
    this.persist();
  }

  teardown() {
    this.actionsMenu?.hide();
    this.selected.clear();
    this.reopen?.remove();
    this.folder = null;
    this.revision++;
    this.afterSearch = null;
    clearTimeout(this.refreshTimer);
    this.observer?.disconnect();
    this.list?.empty();
    this.panel?.remove();
    this.panel = null;
    this.menu = null;
    this.cards.clear();
    this.content.clear();
    this.highlightFolder();
  }

  // Keep the list outside the tab groups so opening an editor never replaces the list.
  placePanel() {
    const root = this.app.workspace.containerEl.querySelector(".workspace-split.mod-root");
    if (!root?.parentElement) return false;
    if (root.previousElementSibling !== this.panel) {
      root.before(this.panel);
      this.observer.disconnect();
      this.observer.observe(root.parentElement);
      this.observer.observe(root);
    }
    this.panel.classList.toggle("sj-b-collapsed",this.collapsed);
    if (this.collapsed) {
      // Place this before the tab strip, outside its scroll area and next to
      // the built-in sidebar toggle. Keep a narrow fallback for hidden tab bars.
      const tabs = [...root.querySelectorAll(".workspace-tab-header-container > .workspace-tab-header-container-inner")]
        .find(strip => strip.parentElement.offsetHeight > 0);
      this.reopen.title = t("展开笔记列表 · ","Expand note list · ") + (this.folder.isRoot() ? this.app.vault.getName() : this.folder.name);
      this.reopen.setAttr("aria-label",this.reopen.title);
      if (tabs) {
        if (tabs.previousElementSibling !== this.reopen) tabs.before(this.reopen);
      } else if (this.reopen.parentElement !== this.panel) this.panel.prepend(this.reopen);
      this.panel.hidden = Boolean(tabs);
    } else {
      this.reopen.remove();
      this.panel.hidden = false;
    }
    this.resize();
    return true;
  }

  resize() {
    if (!this.panel?.isConnected || this.collapsed) return;
    const editor = this.panel.nextElementSibling;
    const space = this.panel.offsetWidth + (editor?.offsetWidth || 0);
    const maximum = Math.max(210,Math.min(620,space-340));
    const width = Math.round(Math.max(210,Math.min(maximum,this.options.width)));
    this.panel.style.width = width + "px";
    this.divider.setAttr("aria-valuenow",String(width));
    this.divider.setAttr("aria-valuemax",String(Math.round(maximum)));
  }

  highlightFolder() {
    const explorer = this.app.workspace.containerEl;
    explorer.classList.toggle("sj-browsing-folders",Boolean(this.folder && !this.collapsed && this.options.foldersOnly));
    for (const row of explorer.querySelectorAll('.nav-folder-title.sj-folder-current')) row.removeClass("sj-folder-current");
    if (!this.folder || this.collapsed) return;
    const selector = '.workspace-leaf-content[data-type="file-explorer"] .nav-folder-title[data-path="' + CSS.escape(this.folder.path) + '"]';
    for (const row of explorer.querySelectorAll(selector)) row.addClass("sj-folder-current");
  }

  includes(path) {
    if (!this.folder || !path) return false;
    const prefix = this.folder.isRoot() ? "" : this.folder.path + "/";
    return path.startsWith(prefix) && (this.options.recursive || !path.slice(prefix.length).includes("/"));
  }

  fileChanged(event,file,oldPath) {
    const removed = event === "delete";
    const previous = removed ? file.path : oldPath;
    this.content.delete(file);
    if (previous) {
      const under = path => path === previous || path.startsWith(previous + "/");
      let changed = false;
      for (const path of [...this.pins]) {
        if (!under(path)) continue;
        this.pins.delete(path);
        if (!removed) this.pins.add(file.path + path.slice(previous.length));
        changed = true;
      }
      if (under(this.previousPath)) {
        this.previousPath = removed ? "" : file.path + this.previousPath.slice(previous.length);
        if (removed && this.folder) return this.close();
        changed = true;
      }
      if (changed) this.persist();
    }
    if (!this.folder) return;
    if (file instanceof TFolder || this.includes(file.path) || this.includes(oldPath)) {
      this.schedule(false,80);
      if (file instanceof TFolder) {
        if (this.collapsed) this.placePanel();
        this.highlightFolder();
      }
    }
  }

  renderLanguage() {
    if (!this.folder || !this.panel) return;
    const search = this.search.value;
    if (!this.collapsed) this.scrollTop = this.list.scrollTop;
    this.revision++;
    clearTimeout(this.refreshTimer);
    this.actionsMenu?.hide();
    this.observer?.disconnect();
    this.reopen?.remove();
    this.panel.remove();
    this.cards.clear();
    this.build();
    this.search.value = search;
    this.clear.hidden = !search;
    if (!this.placePanel()) return this.close();
    this.restoreScroll = this.scrollTop;
    this.schedule();
  }

  build() {
    this.panel = document.createElement("aside");
    this.panel.className = "sj-browser";
    this.panel.setAttr("aria-label",t("文件夹笔记列表","Folder note list"));
    this.reopen = button(this.panel,t("展开笔记列表","Expand note list"),() => this.open(this.folder),
      {cls:"sj-b-reopen",icon:"panel-left-open",iconOnly:true});
    const header = this.panel.createDiv({cls:"sj-b-head"});
    const top = header.createDiv({cls:"sj-b-top"});
    this.title = top.createEl("strong");
    button(top,t("收起笔记列表","Collapse note list"),() => this.collapse(),{cls:"sj-b-icon",icon:"panel-left-close",iconOnly:true});
    this.count = header.createDiv({cls:"sj-b-count",attr:{"aria-live":"polite"}});
    const tools = header.createDiv({cls:"sj-b-tools"});
    const search = tools.createDiv({cls:"sj-b-search"});
    setIcon(search.createSpan(),"search");
    this.search = search.createEl("input",{type:"text",attr:{"aria-label":t("在当前文件夹搜索标题、正文或标签","Search titles, text, or tags in this folder"),placeholder:t("搜索笔记","Search notes"),spellcheck:"false"}});
    this.clear = button(search,t("清除搜索","Clear search"),() => {
      this.search.value = "";
      this.search.oninput();
      this.search.focus();
    },{cls:"sj-b-icon",icon:"x",iconOnly:true});
    this.search.oninput = () => {
      this.query = this.search.value.trim().toLocaleLowerCase();
      this.clear.hidden = !this.search.value;
      this.schedule(true,110);
    };
    this.search.onkeydown = e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "ArrowDown" || e.key === "Enter") {
        e.preventDefault();
        const first = this.list.querySelector(".sj-b-open");
        if (this.busy) {
          this.afterSearch = e.key;
        } else if (e.key === "Enter") first?.click();
        else first?.focus();
      }
      if (e.key === "Escape") {
        e.stopPropagation();
        this.clearFilters();
        this.schedule(true);
      }
    };
    this.more = button(tools,t("筛选、排序和视图","Filter, sort, and view"),() => {
      if (this.menu.hidden) this.showMenu();
      else this.hideMenu();
    },{cls:"sj-b-icon sj-b-more",icon:"ellipsis",iconOnly:true});
    this.more.setAttr("aria-expanded","false");
    this.chips = header.createDiv({cls:"sj-b-chips"});
    this.selectionBar = header.createDiv({cls:"sj-b-selection"});
    this.selectionBar.hidden = true;
    this.selectionCount = this.selectionBar.createSpan({attr:{"aria-live":"polite"}});
    button(this.selectionBar,t("移动所选笔记","Move selected notes"),() => new MoveNotes(this,[...this.selected]).open(),
      {cls:"sj-b-icon",icon:"folder-input",iconOnly:true});
    button(this.selectionBar,t("删除所选笔记","Delete selected notes"),() => new TrashNotes(this,[...this.selected]).open(),
      {cls:"sj-b-icon sj-b-warning",icon:"trash-2",iconOnly:true});
    button(this.selectionBar,t("取消选择","Clear selection"),() => this.clearSelection(),
      {cls:"sj-b-icon",icon:"x",iconOnly:true});
    this.menu = this.panel.createDiv({cls:"sj-b-menu"});
    this.menu.hidden = true;
    this.panel.onkeydown = e => {
      if (e.key === "Escape" && !this.menu.hidden) {
        e.preventDefault();
        e.stopPropagation();
        this.hideMenu();
        this.more.focus();
      } else if (e.key === "Escape" && this.selected.size) {
        e.stopPropagation();
        this.clearSelection();
      }
    };
    this.list = this.panel.createDiv({cls:"sj-b-list",attr:{role:"list","aria-label":t("笔记","Notes")}});
    this.list.onkeydown = e => {
      const row = e.target.closest(".sj-b-row");
      if (!row || !["ArrowUp","ArrowDown"].includes(e.key)) return;
      e.preventDefault();
      const next = e.key === "ArrowUp" ? row.previousElementSibling : row.nextElementSibling;
      if (next) (next.querySelector(".sj-b-open") || next).focus();
      else if (e.key === "ArrowUp") this.search.focus();
    };
    this.divider = this.panel.createDiv({cls:"sj-b-divider",attr:{
      role:"separator",tabindex:"0","aria-label":t("调整笔记列表宽度","Resize note list"),"aria-orientation":"vertical","aria-valuemin":"210"
    }});
    this.observer = new ResizeObserver(() => this.resize());
    this.wireDivider();
  }

  wireDivider() {
    const bar = this.divider;
    let left;
    const change = width => {
      this.options.width = Math.max(210,Math.min(620,width));
      this.resize();
    };
    bar.onpointerdown = e => {
      if (e.button !== 0) return;
      e.preventDefault();
      left = this.panel.getBoundingClientRect().left;
      bar.setPointerCapture(e.pointerId);
    };
    bar.onpointermove = e => {
      if (bar.hasPointerCapture(e.pointerId)) change(e.clientX-left);
    };
    bar.onlostpointercapture = () => this.persist();
    bar.ondblclick = () => { change(332); this.persist(); };
    bar.onkeydown = e => {
      if (!["ArrowLeft","ArrowRight"].includes(e.key)) return;
      e.preventDefault();
      change(this.panel.offsetWidth + (e.key === "ArrowLeft" ? -16 : 16));
      this.persist();
    };
  }

  hideMenu() {
    this.menu.hidden = true;
    this.more.setAttr("aria-expanded","false");
  }

  showMenu() {
    this.menu.empty();
    const top = this.more.getBoundingClientRect().bottom - this.panel.getBoundingClientRect().top + 6;
    this.menu.style.top = top + "px";
    this.menu.style.maxHeight = "calc(100% - " + (top + 10) + "px)";
    this.menu.hidden = false;
    this.more.setAttr("aria-expanded","true");
    const field = (label,choices,current,change) => {
      const row = this.menu.createEl("label",{cls:"sj-b-option"});
      row.createSpan({text:label});
      const select = row.createEl("select",{attr:{"aria-label":label}});
      for (const [value,text] of Object.entries(choices)) select.createEl("option",{text,attr:{value}});
      select.value = current;
      select.onchange = () => {
        change(select.value);
        this.persist();
        this.schedule(true);
      };
      return select;
    };
    const toggle = (label,key) => {
      const row = this.menu.createEl("label",{cls:"sj-b-option"});
      row.createSpan({text:label});
      const box = row.createEl("input",{type:"checkbox"});
      box.checked = this.options[key];
      box.onchange = () => {
        this.options[key] = box.checked;
        this.persist();
        if (key === "foldersOnly") this.highlightFolder();
        else this.schedule(true);
      };
    };
    const first = field(t("筛选","Filter"),FILTERS,this.filter,value => { this.filter = value; });
    field(t("排序","Sort"),SORTS,this.options.sort,value => { this.options.sort = value; });
    field(t("视图","View"),VIEWS,this.options.view,value => { this.options.view = value; });
    this.menu.createDiv({cls:"sj-b-separator"});
    toggle(t("包含子文件夹","Include subfolders"),"recursive");
    toggle(t("左栏收起笔记文件","Hide notes in file explorer"),"foldersOnly");
    first.focus();
  }

  clearFilters() {
    this.filter = "all";
    this.query = "";
    this.search.value = "";
    this.clear.hidden = true;
    this.hideMenu();
  }

  schedule(reset = false, delay = 0) {
    if (!this.folder || this.collapsed) return;
    const revision = ++this.revision;
    this.busy = true;
    if (reset) {
      this.clearSelection();
      this.limit = PAGE_SIZE;
      this.restoreScroll = null;
      this.afterSearch = null;
      this.list.scrollTop = 0;
    }
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refresh(revision).catch(err => {
        if (revision !== this.revision) return;
        this.busy = false;
        this.count.setText(t("无法加载笔记","Unable to load notes"));
        report(err);
      });
    },delay);
  }

  async read(file) {
    const {mtime,size} = file.stat;
    const cached = this.content.get(file);
    if (cached?.mtime === mtime && cached.size === size) return cached;
    try {
      const source = await this.app.vault.cachedRead(file);
      const result = {mtime,size,summary:noteSummary(source,file.basename),raw:source.toLocaleLowerCase()};
      if (this.folder && this.includes(file.path) && !hiddenPath(this.app,file.path) && size < 250000) {
        if (this.content.size >= 160) this.content.delete(this.content.keys().next().value);
        this.content.set(file,result);
      }
      return result;
    } catch {
      return {summary:t("暂时无法读取正文","Preview unavailable"),raw:"",failed:true};
    }
  }

  async refresh(revision) {
    const {folder,filter,options} = this;
    const terms = this.query.split(/\s+/).filter(Boolean);
    const searching = terms.length > 0;
    const files = folderNotes(folder,options.recursive).filter(f=>!hiddenPath(this.app,f.path));
    const entries = [];
    this.title.setText(folder.isRoot() ? this.app.vault.getName() : folder.name);
    this.title.title = folder.path;
    this.panel.dataset.view = options.view;
    this.chips.empty();
    if (filter !== "all") button(this.chips,FILTERS[filter] + " ×",() => {
      this.filter = "all";
      this.hideMenu();
      this.schedule(true);
    },{cls:"sj-b-chip"});
    for (const file of files) {
      const pinned = this.pins.has(file.path);
      if (filter === "pinned" && !pinned) continue;
      const meta = this.app.metadataCache.getFileCache(file);
      const tags = meta ? getAllTags(meta) || [] : [];
      if ((filter === "tagged" && !tags.length) || (filter === "untagged" && tags.length)) continue;
      entries.push({file,pinned,tags});
    }
    entries.sort((a,b) => compareNotes(a,b,options.sort));
    if (searching) this.count.setText(t("正在搜索 ","Searching ")+browserNoteCount(entries.length)+"…");
    const matches = [];
    let failures = 0;
    const needsText = searching || options.view === "cards";
    const scan = searching ? entries : entries.slice(0,this.limit);
    if (needsText) {
      for (let offset=0; offset<scan.length; offset+=8) {
        const rows = scan.slice(offset,offset+8);
        const contents = await Promise.all(rows.map(row => this.read(row.file)));
        if (revision !== this.revision) return;
        rows.forEach((row,index) => {
          const data = contents[index];
          if (data.failed) failures++;
          if (searching) {
            const key = [row.file.basename,...row.tags].join(" ").toLocaleLowerCase();
            if (!terms.every(term => key.includes(term) || data.raw.includes(term))) return;
          }
          if (options.view === "cards" && (!searching || matches.length < this.limit)) {
            row.preview = searching ? matchSummary(data.summary,terms) : data.summary.slice(0,260);
          }
          if (searching) matches.push(row);
        });
      }
    }
    const results = searching ? matches : entries;
    const filtered = searching || filter !== "all";
    const scope = options.recursive ? t("含子文件夹","With subfolders") : t("仅当前文件夹","This folder");
    const count = filtered ? results.length + " / " + files.length : files.length;
    this.count.setText(scope + " · " + browserNoteCount(count,files.length) + (failures ? " · " + failures + t(" 篇读取失败"," failed") : ""));
    this.renderRows(results,filtered);
    this.busy = false;
    const first = this.list.querySelector(".sj-b-open");
    if (this.afterSearch === "Enter") first?.click();
    if (this.afterSearch === "ArrowDown") first?.focus();
    this.afterSearch = null;
  }

  async openNote(file,newTab = false) {
    checkNote(this.app,file);
    this.hideMenu();
    const {workspace} = this.app;
    const current = workspace.getMostRecentLeaf(workspace.rootSplit);
    const systemTab = current && [CHECKIN_REPORT,HISTORY_VIEW].includes(current.view.getViewType());
    const leaf = current && !systemTab && !current.getViewState().pinned && !newTab ? current : workspace.getLeaf("tab");
    await leaf.openFile(file,{active:true});
    this.highlightFile(workspace.getActiveFile(),false);
  }

  togglePin(file) {
    checkNote(this.app,file);
    if (this.pins.has(file.path)) this.pins.delete(file.path);
    else this.pins.add(file.path);
    this.persist();
    this.schedule();
  }

  toggleSelection(file) {
    checkNote(this.app,file);
    if (this.selected.has(file)) this.selected.delete(file);
    else this.selected.add(file);
    this.syncSelection();
  }

  clearSelection() {
    if (!this.selected.size) return;
    this.selected.clear();
    this.syncSelection();
  }

  syncSelection() {
    // Never include a hidden result in a bulk operation.
    for (const file of this.selected) {
      if (!this.cards.has(file.path) || this.app.vault.getAbstractFileByPath(file.path) !== file) this.selected.delete(file);
    }
    const paths = new Set([...this.selected].map(file => file.path));
    this.selectionBar.hidden = !paths.size;
    this.selectionCount.setText(t("已选 "+paths.size+" 篇",paths.size+" selected"));
    this.list.classList.toggle("sj-b-selecting",paths.size > 0);
    for (const [path,row] of this.cards) {
      row.classList.toggle("sj-b-picked",paths.has(path));
      const open = row.querySelector(".sj-b-open");
      if (paths.size) open.setAttr("aria-pressed",String(paths.has(path)));
      else open.removeAttribute("aria-pressed");
    }
  }

  async runBatch(targets,verb,action) {
    if (this.operating) throw Error(t("请等待上一次文件操作完成","Wait for the previous file operation to finish."));
    this.operating = true;
    let done = 0;
    try {
      for (const target of targets) {
        checkNote(this.app,target.file,target.path);
        await action(target);
        this.selected.delete(target.file);
        done++;
      }
      this.clearSelection();
      new Notice(t("已将 ","Moved ")+browserNoteCount(done)+verb,2200);
    } catch (err) {
      throw Error(t("已完成 ","Stopped after ") + done + " / " + targets.length + t("，操作中止。",". ") + (err.message || err));
    } finally {
      this.operating = false;
      if (this.folder) this.syncSelection();
      this.schedule();
    }
  }

  async moveNotes(files,folder) {
    checkAccess(this.app,folder.path);
    const {vault,fileManager} = this.app;
    const targets = files.filter(file => file.parent !== folder).map(file => ({
      file, path:file.path, next:notePath(folder,file.name)
    }));
    if (!targets.length) return;
    const names = new Set();
    for (const {file,path,next} of targets) {
      checkNote(this.app,file,path);
      const key = next.toLocaleLowerCase();
      if (names.has(key)) throw Error(t("所选笔记中有同名文件，请先重命名：","Two selected notes have the same name. Rename one first. ") + file.name);
      names.add(key);
      await ensureAvailable(vault,next);
    }
    const destination = folder.isRoot() ? t("根目录","vault root") : folder.path;
    await this.runBatch(targets,t("移到「"+destination+"」"," to “"+destination+"”"),async ({file,next}) => {
      if (folder !== vault.getRoot() && vault.getAbstractFileByPath(folder.path) !== folder ||
          notePath(folder,file.name) !== next) throw Error(t("目标文件夹已更改，请重新选择","The destination folder has changed. Select it again."));
      await fileManager.renameFile(file,next);
    });
  }

  async copyNote(file,destination = file.parent) {
    checkAccess(this.app,destination.path);
    const {vault} = this.app;
    const path = file.path;
    const same = file.parent === destination;
    let number = same ? 1 : 0;
    let next;
    do {
      const suffix = number ? t(" - 副本"," - Copy") + (number > 1 ? " " + number : "") : "";
      next = notePath(destination,file.basename + suffix + "." + file.extension);
      number++;
    } while (vault.getAbstractFileByPath(next) || await vault.adapter.exists(next));
    checkNote(this.app,file,path);
    const copy = await vault.copy(file,next);
    new Notice(t("已创建 ","Created ") + copy.path,2300);
    if (same && this.folder && !this.collapsed) await this.openNote(copy);
  }

  showFileMenu(file,row,more,event) {
    this.hideMenu();
    this.actionsMenu?.hide();
    const menu = new Menu();
    this.actionsMenu = menu;
    row.addClass("sj-b-menu-open");
    more.setAttr("aria-expanded","true");
    menu.onHide(() => {
      row.removeClass("sj-b-menu-open");
      more.setAttr("aria-expanded","false");
      if (this.actionsMenu === menu) this.actionsMenu = null;
    });
    const action = (label,icon,fn,danger = false) => menu.addItem(item => {
      item.setTitle(label).setIcon(icon).setWarning(danger).onClick(async () => {
        try {
          checkNote(this.app,file);
          await fn();
        } catch (err) { report(err); }
      });
    });
    const copyText = async (text,label) => {
      await window.navigator.clipboard.writeText(text);
      new Notice(t("已复制","Copied ") + label,1500);
    };
    action(t("打开笔记","Open note"),"file-text",() => this.openNote(file));
    action(t("在新标签页打开","Open in new tab"),"square-arrow-out-up-right",() => this.openNote(file,true));
    action(t("选择笔记","Select note"),"square-check",() => this.toggleSelection(file));
    action(this.pins.has(file.path) ? t("取消置顶","Unpin note") : t("置顶笔记","Pin note"),"star",() => this.togglePin(file));
    menu.addSeparator();
    action(t("重命名…","Rename…"),"pencil",() => new RenameNote(this.app,file).open());
    action(t("移动到文件夹…","Move to folder…"),"folder-input",() => new MoveNotes(this,[file]).open());
    action(t("创建副本","Duplicate note"),"copy-plus",() => this.copyNote(file));
    const templates = this.app.vault.getAbstractFileByPath("模板") ?? this.app.vault.getAbstractFileByPath("Templates");
    if (templates instanceof TFolder && file.parent !== templates) {
      action(t("另存为模板","Save as template"),"layout-template",() => this.copyNote(file,templates));
    }
    menu.addSeparator();
    action(t("复制笔记链接","Copy note link"),"link",() => copyText(this.app.fileManager.generateMarkdownLink(
      file,this.app.workspace.getActiveFile()?.path || ""),t("笔记链接","note link")));
    action(t("复制文件路径","Copy file path"),"folder-tree",() => copyText(file.path,t("库内路径","vault path")));
    action(t("复制 Markdown","Copy Markdown"),"copy",async () => copyText(await this.app.vault.cachedRead(file),"Markdown"));
    this.app.workspace.trigger("file-menu",menu,file,"roadmap-folder-list",this.app.workspace.getMostRecentLeaf(this.app.workspace.rootSplit));
    menu.addSeparator();
    action(t("删除笔记…","Delete note…"),"trash-2",() => new TrashNotes(this,[file]).open(),true);
    if (event) menu.showAtMouseEvent(event);
    else {
      const rect = more.getBoundingClientRect();
      menu.showAtPosition({x:rect.left,y:rect.bottom,width:rect.width});
    }
  }

  renderRows(results,filtered) {
    const top = this.restoreScroll ?? this.list.scrollTop;
    this.restoreScroll = null;
    const focused = this.list.ownerDocument.activeElement?.closest?.(".sj-b-row");
    const focusedPath = focused?.dataset.path;
    const focusedButton = focused?.querySelector("button:focus")?.classList;
    const focusClass = ["sj-b-pin","sj-b-file-more","sj-b-trash"].find(cls => focusedButton?.contains(cls)) || "sj-b-open";
    this.cards.clear();
    this.list.empty();
    if (!results.length) {
      const empty = this.list.createDiv({cls:"sj-b-empty"});
      setIcon(empty.createSpan(),filtered ? "search-x" : "folder-open");
      empty.createDiv({text:filtered ? t("没有匹配的笔记","No matching notes") : t("这个文件夹里还没有笔记","This folder has no notes yet.")});
      if (filtered) button(empty,t("清除搜索和筛选","Clear search and filters"),() => {
        this.clearFilters();
        this.schedule(true);
        this.search.focus();
      },{cls:"sj-b-reset"});
    }
    const now = moment();
    this.lastDay = now.format(dayFormat);
    for (const row of results.slice(0,this.limit)) this.renderRow(row,now);
    if (results.length > this.limit) {
      const next = Math.min(PAGE_SIZE,results.length-this.limit);
      button(this.list,t("再显示 "+next+" 篇","Show "+next+" more"),() => {
        this.limit += PAGE_SIZE;
        this.schedule();
      },{cls:"sj-b-load"});
    }
    this.list.scrollTop = top;
    const active = this.app.workspace.getActiveFile();
    this.highlightFile(active,false);
    if (this.selected.size) this.syncSelection();
    if (focusedPath) this.cards.get(focusedPath)?.querySelector("." + focusClass)?.focus({preventScroll:true});
  }

  renderRow({file,tags,pinned,preview},now) {
    const row = this.list.createDiv({cls:"sj-b-row",attr:{role:"listitem","data-path":file.path}});
    this.cards.set(file.path,row);
    const open = row.createEl("button",{cls:"sj-b-open",attr:{type:"button",title:file.path,"aria-label":file.basename}});
    open.createSpan({cls:"sj-b-name",text:file.basename});
    if (this.options.view === "cards") {
      open.createSpan({cls:"sj-b-preview",text:preview || t("空笔记","Empty note")});
    }
    const details = open.createSpan({cls:"sj-b-meta"});
    const created = ["created","first"].includes(this.options.sort);
    const time = created ? file.stat.ctime : file.stat.mtime;
    details.createEl("time",{text:listedDate(time,now),attr:{title:(created ? t("创建于 ","Created ") : t("更新于 ","Modified ")) + moment(time).format("YYYY-MM-DD HH:mm")}});
    if (file.parent !== this.folder) details.createSpan({cls:"sj-b-location",text:file.parent?.name || ""});
    if (tags.length) details.createSpan({cls:"sj-b-tags",text:tags.join("  ")});
    open.onclick = e => {
      if (this.selected.size) {
        try { this.toggleSelection(file); } catch (err) { report(err); }
      } else this.openNote(file,e.ctrlKey || e.metaKey).catch(report);
    };
    const star = button(row,pinned ? t("取消置顶","Unpin note") : t("置顶笔记","Pin note"),() => this.togglePin(file),
      {cls:"sj-b-icon sj-b-pin",icon:"star",iconOnly:true});
    star.setAttr("aria-pressed",String(pinned));
    const more = button(row,t("更多操作","More actions"),() => this.showFileMenu(file,row,more),
      {cls:"sj-b-icon sj-b-file-more",icon:"ellipsis",iconOnly:true});
    more.setAttr("aria-haspopup","menu");
    more.setAttr("aria-expanded","false");
    button(row,t("删除笔记","Delete note"),() => new TrashNotes(this,[file]).open(),
      {cls:"sj-b-icon sj-b-trash sj-b-warning",icon:"trash-2",iconOnly:true});
    row.oncontextmenu = e => {
      e.preventDefault();
      e.stopPropagation();
      if (!this.selected.size) this.showFileMenu(file,row,more,e);
    };
  }

  highlightFile(file,scroll) {
    if (!this.folder || this.collapsed) return;
    const current = this.cards.get(file?.path);
    for (const row of this.cards.values()) {
      row.classList.toggle("is-current",row === current);
      row.querySelector(".sj-b-open").setAttr("aria-current",String(row === current));
    }
    if (scroll) current?.scrollIntoView({block:"nearest"});
  }
}

// Formatting operates on the CodeMirror instance that owns the panel, even in a split window.

const TOOLBAR_KEY = "roadmap-journal:format-toolbar";
const FORMAT_GROUPS = [
  [["undo","撤销","Undo","undo-2"],["redo","重做","Redo","redo-2"]],
  [["heading","标题与正文","Headings and paragraphs","heading"],["bold","加粗","Bold","bold"],["italic","斜体","Italic","italic"],
   ["strike","删除线","Strikethrough","strikethrough"],["highlight","高亮","Highlight","highlighter"],["code","行内代码","Inline code","code"]],
  [["link","插入网页链接","Insert web link","link"],["wiki","链接到笔记","Link to note","link-2"],["attach","嵌入库内附件","Embed attachment","paperclip"],
   ["embed","嵌入笔记","Embed note","file-input"],["sectionLink","链接到标题或段落","Link to heading or block","link-2"],["imageSize","调整图片尺寸","Resize image","scaling"]],
  [["bullet","无序列表","Bulleted list","list"],["task","任务列表","Task list","list-checks"],["number","有序列表","Numbered list","list-ordered"],
   ["quote","引用","Blockquote","quote"],["callout","提示框与折叠提示框","Callouts and foldable callouts","message-square-text"],
   ["comment","注释","Comment","message-square-dashed"],["footnote","脚注","Footnote","footprints"]],
  [["table","插入表格","Insert table","table"],["align","表格列对齐","Table column alignment","align-center"],
   ["divider","分隔线","Horizontal rule","minus"],["fence","代码块","Code block","square-code"],["math","行内公式","Inline math","sigma"],
   ["mathBlock","公式块","Math block","square-function"],["mermaid","Mermaid 流程图","Mermaid flowchart","workflow"]],
  [["indentMore","增加缩进","Increase indent","indent-increase"],["indentLess","减少缩进","Decrease indent","indent-decrease"],
   ["swapLineUp","向上移动行","Move line up","arrow-up-from-line"],["swapLineDown","向下移动行","Move line down","arrow-down-from-line"],
   ["toggleFold","折叠或展开当前段落","Toggle fold","fold-vertical"],["foldAll","全部折叠","Fold all","chevrons-down-up"],
   ["unfoldAll","全部展开","Unfold all","chevrons-up-down"],["clearFormat","清除格式","Clear formatting","remove-formatting"]],
  [["textStyle","文字样式（HTML）","Text style (HTML)","palette"],["brush","格式刷","Format painter","paintbrush"]]
];
const TOOLS = new Map(FORMAT_GROUPS.flatMap((items,group) =>
  items.map(([key,zh,en,icon]) => [key,{key,get label() { return t(zh,en); },icon,group}])));
const BASIC_TOOLS = ["undo","redo","heading","bold","italic","strike","highlight","code",
  "link","wiki","bullet","task","number","quote","table"];
const EDITOR_ACTIONS = new Set(["indentMore","indentLess","swapLineUp","swapLineDown","toggleFold","foldAll","unfoldAll"]);
const NATIVE_ACTIONS = {
  bold:"toggle-bold",italic:"toggle-italics",strike:"toggle-strikethrough",highlight:"toggle-highlight",
  code:"toggle-code",bullet:"toggle-bullet-list",number:"toggle-numbered-list",quote:"toggle-blockquote",
  math:"toggle-inline-math",clearFormat:"clear-formatting"
};
const COMMAND_PREFIX = "cmd:";
const TOOL_POPUPS = new Set(["heading","callout","align","brush","more"]);

function toolLayout(saved) {
  // Omitted tools introduced by an update are discoverable without changing a saved toolbar.
  const seen = new Set();
  const clean = ids => (Array.isArray(ids) ? ids : []).filter(key => {
    if (typeof key !== "string" || seen.has(key) ||
        !(TOOLS.has(key) || (key.startsWith(COMMAND_PREFIX) && key.length > COMMAND_PREFIX.length))) return false;
    seen.add(key);
    return true;
  });
  const bar = clean(Array.isArray(saved?.bar) ? saved.bar : BASIC_TOOLS);
  const menu = clean(saved?.menu);
  const hidden = clean(saved?.hidden).filter(key => TOOLS.has(key));
  menu.push(...clean([...TOOLS.keys()]));
  return {bar,menu,hidden};
}

function moveTool(layout,key,zone,index) {
  for (const id of ["bar","menu","hidden"]) {
    const at = layout[id].indexOf(key);
    if (at !== -1) layout[id].splice(at,1);
  }
  // Removed external commands can always be added again from the command picker.
  if (zone === "hidden" && !TOOLS.has(key)) return;
  const list = layout[zone];
  list.splice(index === undefined ? list.length : Math.max(0,index),0,key);
}

// The optional command registry is internal to Obsidian. Store IDs, never callbacks.
function lookupCommand(app,id) {
  const registry = app.commands;
  if (!registry) return null;
  const command = registry.findCommand?.(id) || registry.commands?.[id] ||
    (!registry.commands && !registry.findCommand && registry.listCommands?.().find(c => c.id === id));
  return command?.id === id ? command : null;
}

function describeTool(app,key) {
  if (TOOLS.has(key)) return TOOLS.get(key);
  const id = key.slice(COMMAND_PREFIX.length);
  const command = lookupCommand(app,id);
  return {key,label:command?.name || t("未启用 · ","Unavailable · ") + id,
    icon:command?.icon || "command",group:-1,unavailable:!command,needsLabel:command && !command.icon};
}

function toolIcon(el,icon) {
  setIcon(el,icon);
  if (!el.querySelector("svg")) setIcon(el,"command");
}
const INLINE = {bold:"**", italic:"*", strike:"~~", highlight:"==", code:"\x60", math:"$"};
const LIST_MARK = /^((?:[-+*]|\d+[.)])\s+)(\[[ xX]\]\s+)?/;
const HEADING_MARK = /^(#{1,6})(?:[ \t]+|$)/;

function lineParts(text) {
  const indent = text.match(/^[ \t]*/)[0];
  const rest = text.slice(indent.length);
  const quotes = rest.match(/^(?:>[ \t]*)*/)[0];
  const body = rest.slice(quotes.length);
  const heading = body.match(HEADING_MARK);
  const list = body.match(LIST_MARK);
  const type = list ? (list[2] ? "task" : /^\d/.test(list[1]) ? "number" : "bullet") : "";
  return {indent,quotes,heading,list,type};
}

function linePlan(doc,range,kind) {
  const {from,to} = range;
  const first = doc.lineAt(from);
  const last = doc.lineAt(to > from ? to-1 : to);
  const lines = [];
  for (let n=first.number; n<=last.number; n++) {
    const line = doc.line(n);
    if (line.text.trim() || first.number === last.number) {
      lines.push({line,...lineParts(line.text)});
    }
  }
  const remove = lines.every(part => kind === "quote" ? part.quotes : part.type === kind);
  const changes = [];
  let index = 0;
  for (const {line,indent,quotes,heading,list,type} of lines) {
    let start = line.from + indent.length;
    let before = "", insert = "";
    if (kind === "quote") {
      if (remove) before = quotes.match(/^> ?/)[0];
      else insert = "> ";
    } else {
      start += quotes.length;
      before = heading?.[0] || list?.[0] || "";
      if (/^h[0-6]$/.test(kind)) {
        if (kind === "h0") before = heading?.[0] || "";
        else insert = "#".repeat(Number(kind[1])) + " ";
      } else if (!remove) {
        if (kind === "task") insert = type === "task" ? list[0] : "- [ ] ";
        if (kind === "bullet") insert = "- ";
        if (kind === "number") insert = (++index) + ". ";
      }
    }
    if (before !== insert) changes.push({from:start,to:start+before.length,insert});
  }
  // Map each end past any line prefix, preserving partial and backwards selections.
  const map = pos => {
    let delta = 0;
    for (const edit of changes) {
      if (edit.from > pos) break;
      if (pos <= edit.to) return edit.from + delta + edit.insert.length;
      delta += edit.insert.length - (edit.to-edit.from);
    }
    return pos + delta;
  };
  return {changes,selection:{anchor:map(range.anchor),head:map(range.head)}};
}

// Match either the selected delimiters or their contents. A double asterisk
// alone must not be mistaken for italic formatting.
function inlineSpan(doc,range,kind) {
  const {from,to} = range;
  const mark = INLINE[kind], len = mark.length;
  const same = (start,end) => {
    if (start < 0 || end > doc.length || end-start < len*2 ||
        doc.sliceString(start,start+len) !== mark || doc.sliceString(end-len,end) !== mark) return false;
    if (kind !== "italic") return true;
    const left = doc.sliceString(Math.max(0,start-2),start);
    const right = doc.sliceString(end,end+2);
    return !((left.endsWith("*") && left !== "**") || (right.startsWith("*") && right !== "**") ||
      (end-start >= 4 && doc.sliceString(start,start+2) === "**" && doc.sliceString(end-2,end) === "**" &&
       doc.sliceString(start,start+3) !== "***"));
  };
  if (same(from-len,to+len)) return {start:from-len,end:to+len};
  if (same(from,to)) return {start:from,end:to};
  const line = doc.lineAt(from);
  if (to > line.to || line.length > 12000) return null;
  const chars = {bold:/\*{2,3}/g,italic:/\*{1,3}/g,code:/\x60+/g,strike:/~~/g,highlight:/==/g,math:/\$+/g};
  let opening;
  for (const token of line.text.matchAll(chars[kind])) {
    if (line.text[token.index-1] === "\\" || (kind === "italic" && token[0].length === 2) ||
        (kind === "math" && token[0].length > 1) || (kind === "code" && token[0].length > 1)) continue;
    const at = line.from + token.index;
    if (opening === undefined) {
      if (/\S/.test(line.text[token.index+token[0].length] || "")) {
        opening = {at,after:at + token[0].length};
      }
    } else {
      if (from >= opening.after && to <= at) {
        // A single opening star may pair with the outer star of a triple.
        // Compute both boundaries from their own tokens and verify before editing.
        const start = kind === "italic" ? opening.at : opening.after-len;
        const end = at + (kind === "italic" ? token[0].length : len);
        return same(start,end) ? {start,end} : null;
      }
      opening = undefined;
    }
  }
  return null;
}

function editPlan(from,to,insert,a,b = a) {
  return {changes:{from,to,insert},selection:{anchor:from+a,head:from+b}};
}

function inlinePlan(doc,range,kind) {
  let {from,to} = range;
  const mark = INLINE[kind], len = mark.length;
  const text = doc.sliceString(from,to);
  if (text.trim()) {
    from += text.length - text.trimStart().length;
    to -= text.length - text.trimEnd().length;
  }
  const span = inlineSpan(doc,{from,to},kind);
  if (span) {
    const {start,end} = span;
    const pos = n => Math.max(start,Math.min(n-len,end-2*len));
    return {
      changes:[{from:start,to:start+len,insert:""},{from:end-len,to:end,insert:""}],
      selection:{anchor:pos(range.anchor),head:pos(range.head)}
    };
  }
  const selected = doc.sliceString(from,to);
  const backwards = range.anchor > range.head;
  const tail = len + selected.length;
  return editPlan(from,to,mark + selected + mark,backwards ? tail : len,backwards ? len : tail);
}

function insertBlock(doc,range,kind) {
  const {from,to} = range;
  const end = doc.lineAt(to);
  if (kind === "fence") {
    const text = doc.sliceString(from,to);
    const longest = (text.match(/\x60{3,}/g) || []).reduce((n,s) => Math.max(n,s.length),2);
    const fence = "\x60".repeat(longest+1);
    const prefix = (from > doc.lineAt(from).from ? "\n" : "") + fence + "\n";
    const suffix = (text && text.endsWith("\n") ? "" : "\n") + fence + "\n";
    return editPlan(from,to,prefix + text + suffix,prefix.length,prefix.length+text.length);
  }
  // Insert below a nonempty line. Never replace the user's selection with a template.
  const at = end.to;
  const prefix = end.text ? "\n\n" : at && doc.line(end.number-1).text ? "\n" : "";
  if (kind === "divider") {
    const rule = prefix + (at ? "---\n\n" : "***\n\n");
    return editPlan(at,at,rule,rule.length);
  }
  const firstHeader = t("列 1","Column 1");
  const table = "| "+firstHeader+" | "+t("列 2","Column 2")+" |\n| --- | --- |\n|     |     |\n|     |     |\n\n";
  return editPlan(at,at,prefix + table,prefix.length+2,prefix.length+2+firstHeader.length);
}

class WebLinkDialog extends Modal {
  constructor(app,selection,insert) {
    super(app);
    this.selection = selection;
    this.insert = insert;
  }
  onOpen() {
    this.setTitle(t("插入网页链接","Insert web link"));
    const form = this.contentEl.createEl("form",{cls:"sj-format-link"});
    const urlSelected = /^(?:https?:\/\/|mailto:)\S+$/i.test(this.selection);
    const field = (label,value,placeholder) => {
      const box = form.createEl("label",{text:label});
      const input = box.createEl("input",{type:"text",attr:{placeholder}});
      input.value = value;
      return input;
    };
    const name = field(t("显示文字","Link text"),urlSelected ? "" : this.selection,t("留空时显示网址","Leave blank to show the URL"));
    const url = field(t("网址","URL"),urlSelected ? this.selection : "","https://");
    url.required = true;
    const foot = form.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),() => this.close());
    foot.createEl("button",{cls:"mod-cta",text:t("插入链接","Insert link"),attr:{type:"submit"}});
    form.onsubmit = e => {
      e.preventDefault();
      let href = url.value.trim();
      if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) href = "https://" + href;
      try {
        if (!/^(https?:\/\/|mailto:)/i.test(href)) throw Error();
        new URL(href);
      } catch { new Notice(t("请填写有效的网址或邮件链接","Enter a valid web or email link.")); url.focus(); return; }
      const label = (name.value.trim() || href).replace(/[[\]\\]/g,"\\$&");
      const target = href.replace(/[\s()<>]/g,c => "%" + c.charCodeAt(0).toString(16));
      this.close();
      this.insert("[" + label + "](" + target + ")");
    };
    (urlSelected ? name : url).focus();
  }
  onClose() { this.contentEl.empty(); }
}

class SectionLinkPicker extends FuzzySuggestModal {
  constructor(app,file,onSelect) {
    super(app);
    this.file = file;
    this.onSelect = onSelect;
    this.setPlaceholder(t("选择标题或已有段落 ID","Choose a heading or existing block ID"));
  }
  getItems() {
    const cache = this.app.metadataCache.getFileCache(this.file);
    const headings = (cache?.headings || []).map(h => ({label:"#".repeat(h.level) + " " + h.heading,sub:"#"+h.heading}));
    const blocks = Object.keys(cache?.blocks || {}).map(id => ({label:t("段落 · ^","Block · ^")+id,sub:"#^"+id}));
    return headings.concat(blocks);
  }
  getItemText(item) { return item.label; }
  onChooseItem(item) { this.onSelect(item.sub); }
}

class LinkFilePicker extends FuzzySuggestModal {
  constructor(app,source,kind,selection,insert) {
    super(app);
    this.source = source;
    this.kind = kind;
    this.selection = selection;
    this.insert = insert;
    this.setPlaceholder(kind === "attach" ? t("查找仓库内的图片、PDF 或其他附件","Find an image, PDF, or other attachment in this vault") :
      kind === "embed" ? t("搜索要嵌入的笔记","Find a note to embed") : t("搜索要链接的笔记","Find a note to link to"));
  }
  getItems() {
    const vault = this.app.vault;
    if (this.kind === "attach") return vault.getFiles().filter(f => !jefInternal(f.path) && !hiddenPath(this.app,f.path) && !["md","jotelm"].includes(f.extension.toLowerCase()));
    return vault.getMarkdownFiles().filter(f => !hiddenPath(this.app,f.path) && (this.kind !== "embed" || f.path !== this.source));
  }
  getItemText(file) { return file.path; }
  onChooseItem(file) {
    const insertLink = sub => {
      const link = this.app.fileManager.generateMarkdownLink(file,this.source,sub,this.selection || undefined);
      const embed = this.kind === "embed" || this.kind === "attach";
      this.insert(embed && !link.startsWith("!") ? "!" + link : link);
    };
    if (this.kind !== "sectionLink") return insertLink("");
    const picker = new SectionLinkPicker(this.app,file,insertLink);
    if (picker.getItems().length) picker.open();
    else new Notice(t("这篇笔记还没有标题或段落 ID。","This note has no headings or block IDs yet."));
  }
}

class AddToolPicker extends FuzzySuggestModal {
  constructor(dialog,custom) {
    super(dialog.app);
    this.dialog = dialog;
    this.custom = custom;
    this.setPlaceholder(custom ? t("搜索 Obsidian 或插件命令，选择后加入「更多」","Find an Obsidian or plugin command to add to More") : t("搜索要恢复到「更多」的功能","Find a hidden tool to restore to More"));
  }
  getItems() {
    const {draft} = this.dialog;
    if (!this.custom) return draft.hidden.map(id => describeTool(this.app,id));
    const registry = this.app.commands;
    const items = registry?.commands ? Object.values(registry.commands) : registry?.listCommands?.() || [];
    const added = new Set([...draft.bar,...draft.menu]);
    return items.filter(cmd => cmd?.id && cmd.name && !added.has(COMMAND_PREFIX + cmd.id))
      .map(cmd => ({key:COMMAND_PREFIX + cmd.id,label:cmd.name,icon:cmd.icon || "command"}))
      .sort((a,b) => fileCollator.compare(a.label,b.label));
  }
  getItemText(item) { return item.label; }
  onChooseItem(item) { this.dialog.change(item.key,"menu",0); }
}

class ToolLayoutDialog extends Modal {
  constructor(toolbar) {
    super(toolbar.app);
    this.toolbar = toolbar;
    this.draft = toolLayout(toolbar.layout);
  }
  onOpen() {
    this.setTitle(t("自定义格式工具栏","Customize formatting toolbar"));
    this.modalEl.addClass("sj-tools-modal");
    const el = this.contentEl;
    el.createDiv({cls:"sj-tools-desc",text:t("拖动或用箭头调整位置。工具栏前面的按钮优先显示，新加的命令会出现在「更多」顶部。","Drag buttons or use the arrows to reorder them. The first buttons stay visible on narrow screens. New commands appear at the top of More.")});
    const actions = el.createDiv({cls:"sj-tools-actions"});
    button(actions,t("添加命令","Add command"),() => {
      if (!this.app.commands?.commands && !this.app.commands?.listCommands) {
        new Notice(t("当前版本无法列出命令，仍可编辑内置按钮。","This version cannot list commands. You can still customize built-in buttons."));
        return;
      }
      new AddToolPicker(this,true).open();
    },{cls:"sj-tools-text",icon:"plus"});
    this.restore = button(actions,t("已隐藏","Hidden"),() => new AddToolPicker(this,false).open(),
      {cls:"sj-tools-text",icon:"eye-off"});
    button(actions,t("恢复默认","Reset to defaults"),() => {
      this.draft = toolLayout();
      this.draw();
    },{cls:"sj-tools-text sj-tools-reset",icon:"rotate-ccw"});
    const grid = el.createDiv({cls:"sj-tools-grid"});
    this.zones = {};
    for (const [zone,name] of [["bar",t("工具栏","Toolbar")],["menu",t("更多菜单","More menu")]]) {
      const col = grid.createDiv({cls:"sj-tools-col"});
      const header = col.createDiv({cls:"sj-tools-heading",text:name});
      const count = header.createSpan();
      const list = col.createDiv({cls:"sj-tools-list",attr:{"aria-label":name,role:"list"}});
      this.zones[zone] = {count,list};
      list.ondragover = event => {
        if (!this.dragging) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        this.markDrop(list,event.clientY);
      };
      list.ondrop = event => {
        if (!this.dragging) return;
        event.preventDefault();
        event.stopPropagation();
        const key = this.dragging;
        const index = this.markDrop(list,event.clientY);
        this.endDrag();
        this.change(key,zone,index);
      };
    }
    const foot = el.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),() => this.close());
    button(foot,t("保存布局","Save layout"),() => {
      this.toolbar.saveLayout(this.draft);
      this.close();
    },{cls:"mod-cta"});
    this.draw();
  }

  markDrop(list,y) {
    this.indicator?.classList.remove("sj-drop-before","sj-drop-end");
    const rows = [...list.children].filter(el => el.dataset.tool && el.dataset.tool !== this.dragging);
    const before = rows.find(row => {
      const rect = row.getBoundingClientRect();
      return y < rect.top + rect.height/2;
    });
    this.indicator = before || list;
    this.indicator.addClass(before ? "sj-drop-before" : "sj-drop-end");
    return before ? rows.indexOf(before) : rows.length;
  }

  endDrag() {
    this.dragging = null;
    this.indicator?.classList.remove("sj-drop-before","sj-drop-end");
    this.indicator = null;
    this.contentEl.querySelector(".sj-tool-dragging")?.removeClass("sj-tool-dragging");
  }

  change(key,zone,index) {
    moveTool(this.draft,key,zone,index);
    this.draw();
    const list = this.zones[zone]?.list;
    if (list) {
      const row = list.children[this.draft[zone].indexOf(key)];
      row?.scrollIntoView({block:"nearest"});
      row?.focus({preventScroll:true});
    }
  }

  draw() {
    const count = this.draft.hidden.length;
    this.restore.lastElementChild.setText(t("已隐藏 ","Hidden ") + count);
    this.restore.disabled = !count;
    for (const zone of ["bar","menu"]) {
      const {list,count} = this.zones[zone];
      const keys = this.draft[zone];
      count.setText(String(keys.length));
      const top = list.scrollTop;
      list.empty();
      const bar = zone === "bar";
      if (!keys.length) list.createDiv({cls:"sj-tools-empty",text:bar ? t("拖到这里常驻显示","Drop here to pin to the toolbar") : t("拖到这里放入更多菜单","Drop here to add to More")});
      keys.forEach((key,index) => {
        const tool = describeTool(this.app,key);
        const row = list.createDiv({cls:"sj-tool-row",attr:{tabindex:"0",role:"listitem",title:tool.label}});
        row.dataset.tool = key;
        const grip = row.createSpan({cls:"sj-tools-grip"});
        setIcon(grip,"grip-vertical");
        toolIcon(row.createSpan({cls:"sj-tool-icon"}),tool.icon);
        row.createSpan({cls:"sj-tool-name",text:tool.label});
        if (tool.unavailable) row.addClass("sj-tool-offline");
        row.draggable = true;
        row.ondragstart = e => {
          this.dragging = key;
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("application/x-sj-tool",key);
          row.addClass("sj-tool-dragging");
        };
        row.ondragend = () => this.endDrag();
        const action = (label,icon,fn) => button(row,label,fn,{cls:"sj-tool-btn",icon,iconOnly:true});
        const up = () => this.change(key,zone,Math.max(0,index-1));
        const down = () => this.change(key,zone,index+1);
        const other = () => this.change(key,bar ? "menu" : "bar");
        action(t("上移","Move up"),"chevron-up",up).disabled = !index;
        action(t("下移","Move down"),"chevron-down",down).disabled = index === keys.length-1;
        action(bar ? t("移到更多菜单","Move to More") : t("移到工具栏","Move to toolbar"),bar ? "arrow-right" : "arrow-left",other);
        action(TOOLS.has(key) ? t("隐藏","Hide") : t("移除命令","Remove command"),"x",() => this.change(key,"hidden"));
        row.onkeydown = e => {
          if (!e.altKey || !e.key.startsWith("Arrow")) return;
          e.preventDefault();
          if (e.key === "ArrowUp") up();
          else if (e.key === "ArrowDown") down();
          else if ((e.key === "ArrowRight") === bar) other();
        };
      });
      list.scrollTop = top;
    }
  }
  onClose() { this.contentEl.empty(); }
}

class FormatSettings extends PluginSettingTab {
  constructor(toolbar) {
    super(toolbar.app,toolbar.plugin);
    this.toolbar = toolbar;
  }
  display() {
    this.containerEl.empty();
    renderLanguageSetting(this);
    const browser=this.toolbar.plugin.folderBrowser;
    if (browser) new Setting(this.containerEl)
      .setName(t("启用文件夹笔记列表","Enable folder note list"))
      .setDesc(t("点击文件夹时，在中栏显示笔记列表。关闭后使用 Obsidian 原生文件列表。此设置仅保存在本机的当前仓库。",
        "Click a folder to show its notes in a middle pane. Turn this off to use Obsidian’s file explorer. Saved locally for this vault."))
      .addToggle(toggle=>toggle.setValue(browser.options.enabled).onChange(value=>browser.setEnabled(value)));
    const privacy=this.toolbar.plugin.privacy;
    if (privacy) {
      new Setting(this.containerEl).setName(t("隐私保护","Privacy")).setHeading();
      new Setting(this.containerEl).setName(t("文件夹保护","Folder protection")).setDesc(t("右键文件夹选择「设置访问密码」防误看，或「加密文件夹」原地保护内容。文件名可见，加密前请备份。","Right-click a folder and choose “Set access password” to prevent casual viewing or “Encrypt folder” to encrypt files in place. File names remain visible. Back up your files first."));
      new Setting(this.containerEl).setName(t("闲置后自动锁定","Auto-lock when idle")).setDesc(t("同时锁定访问密码、加密文件夹和旧版私密空间。","Lock password-protected folders, encrypted folders, and legacy private spaces together."))
        .addDropdown(d=>d.addOptions({"5":t("5 分钟","5 minutes"),"15":t("15 分钟","15 minutes"),"30":t("30 分钟","30 minutes"),"0":t("仅手动锁定","Manual only")}).setValue(String(privacy.minutes))
          .onChange(v=>{privacy.persist(privacy.rules,Number(v));privacy.touched=Date.now();}));
      if (this.app.vault.getFiles().some(f=>f.extension==="jotelm") || this.app.loadLocalStorage("roadmap-journal:rescue")?.length) new Setting(this.containerEl).setName(t("旧版私密空间","Legacy private spaces")).setDesc(t("打开已有的 .jotelm 文件或恢复本机加密副本。","Open an existing .jotelm file or recover an encrypted copy on this device."))
        .addButton(b=>b.setButtonText(t("打开","Open")).onClick(()=>new SpacePicker(privacy).open()));
      new Setting(this.containerEl).setName(t("编辑","Editing")).setHeading();
    }
    new Setting(this.containerEl).setName(t("显示 Markdown 格式工具栏","Show Markdown formatting toolbar"))
      .setDesc(t("在桌面版笔记正文上方显示排版按钮。阅读视图自动隐藏，也可右键单击正文切换。","Show formatting buttons above the desktop editor. The toolbar hides in Reading view. Right-click in the editor to toggle it."))
      .addToggle(toggle => toggle.setValue(this.toolbar.enabled).onChange(value => this.toolbar.setEnabled(value)));
    new Setting(this.containerEl).setName(t("工具栏与更多菜单","Toolbar and More menu"))
      .setDesc(t("增减按钮、调整顺序或添加 Obsidian 命令。布局保存在本机的当前仓库。","Add, remove, or reorder buttons and Obsidian commands. The layout is saved locally for this vault."))
      .addButton(btn => btn.setButtonText(t("自定义…","Customize…")).onClick(() => this.toolbar.customize()));
  }
}

class FormatToolbar extends Component {
  constructor(plugin) {
    super();
    this.plugin = plugin;
    this.app = plugin.app;
    const saved = this.app.loadLocalStorage(TOOLBAR_KEY);
    this.enabled = saved?.enabled !== false;
    this.layout = toolLayout(saved?.layout);
    this.panels = new Set();
  }
  onload() {
    try {
      const {showPanel} = require("@codemirror/view");
      this.extension = showPanel.of(view => new FormatPanel(this,view));
      this.extensions = this.enabled ? [this.extension] : [];
      this.plugin.registerEditorExtension(this.extensions);
    } catch (err) {
      console.error(this.plugin.manifest.name+t(" · 格式工具栏"," · Formatting toolbar"),err);
      const name = this.plugin.manifest.name;
      new Notice(t("无法加载格式工具栏，"+name+"的其他功能仍可使用","Could not load the formatting toolbar. Other "+name+" features are still available."));
      return;
    }
    localizedCommand(this.plugin,{id:"toggle-format-toolbar",name:() => t("显示或隐藏 Markdown 格式工具栏","Toggle Markdown formatting toolbar"),
      callback:() => this.setEnabled(!this.enabled)});
    localizedCommand(this.plugin,{id:"customize-format-toolbar",name:() => t("自定义格式工具栏与更多菜单","Customize formatting toolbar and More menu"),
      callback:() => this.customize()});
    this.app.workspace.onLayoutReady?.(() => {
      if (this.plugin.live && this.layout.bar.some(key => key.startsWith(COMMAND_PREFIX))) {
        for (const panel of this.panels) panel.buildButtons();
      }
    });
    this.registerEvent(this.app.workspace.on("editor-menu",(menu,editor,info) => {
      if (!info?.file || info.file.extension !== "md") return;
      menu.addItem(item => item.setTitle(this.enabled ? t("隐藏格式工具栏","Hide formatting toolbar") : t("显示格式工具栏","Show formatting toolbar"))
        .setIcon("panel-top").onClick(() => this.setEnabled(!this.enabled)));
    }));
  }
  customize() { new ToolLayoutDialog(this).open(); }
  persist() {
    this.app.saveLocalStorage(TOOLBAR_KEY,{enabled:this.enabled,layout:this.layout});
  }
  saveLayout(layout) {
    this.layout = toolLayout(layout);
    this.persist();
    for (const panel of this.panels) panel.buildButtons();
  }
  move(key,zone,index) {
    const next = toolLayout(this.layout);
    moveTool(next,key,zone,index);
    this.saveLayout(next);
  }
  setEnabled(enabled) {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    this.extensions.length = 0;
    if (enabled) this.extensions.push(this.extension);
    this.app.workspace.updateOptions();
    this.persist();
  }
}

function advancedBlockPlan(doc,range,kind) {
  const {from,to} = range;
  const backwards = range.anchor > range.head;
  const wrap = (start,end,left,body,right) => {
    const a = left.length, b = a + body.length;
    return editPlan(start,end,left + body + right,backwards ? b : a,backwards ? a : b);
  };

  if (kind === "footnote") {
    // Keep the reference and its definition in one undoable transaction.
    const source = doc.sliceString(0,doc.length);
    const used = new Set();
    for (const match of source.matchAll(/\[\^(\d+)\]/g)) used.add(match[1]);
    let n = 1;
    while (used.has(String(n))) n++;
    const ref = "[^" + n + "]";
    const at = from + source.slice(from,to).trimEnd().length;
    const gap = at === doc.length ? "\n\n" : source.endsWith("\n\n") ? "" : source.endsWith("\n") ? "\n" : "\n\n";
    const def = gap + ref + ": ";
    if (at === doc.length) return editPlan(at,at,ref + def,ref.length + def.length);
    const cursor = doc.length + ref.length + def.length;
    return {changes:[{from:at,to:at,insert:ref},{from:doc.length,to:doc.length,insert:def}],
      selection:{anchor:cursor,head:cursor}};
  }

  // A selection ending at column zero should leave the next line alone.
  let start = from, end = to;
  if (to > from && doc.lineAt(to).from === to) end--;
  let text = doc.sliceString(start,end);
  if (kind === "comment") {
    if (text.length >= 4 && text.startsWith("%%") && text.endsWith("%%") && !text.slice(2,-2).includes("%%"))
      return wrap(start,end,"",text.slice(2,-2),"");
    if (text.includes("%%")) throw new Error(t("选区中已有 %%，请单独选择一段注释。","The selection includes %%. Select one comment at a time."));
    if (start >= 2 && end+2 <= doc.length && doc.sliceString(start-2,start) === "%%" &&
        doc.sliceString(end,end+2) === "%%") return wrap(start-2,end+2,"",text,"");
    const newline = text.includes("\n") && start > doc.lineAt(start).from ? "\n" : "";
    return wrap(start,end,newline + "%%",text,"%%");
  }

  // Insert templates below the last touched line. Blank lines isolate the
  // new block so a callout cannot absorb the following paragraph.
  if (kind === "mermaid" || from === to) {
    start = end = doc.lineAt(end).to;
    text = "";
  }
  const before = doc.sliceString(Math.max(0,start-2),start);
  const after = doc.sliceString(end,Math.min(doc.length,end+2));
  const left = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const right = after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
  if (kind === "mermaid") {
    return wrap(start,end,left + "```mermaid\nflowchart TD\n    A[",t("开始","Start"),"] --> B["+t("结束","End")+"]\n```" + right);
  }
  if (kind === "mathBlock") {
    if (text.includes("$$")) throw new Error(t("请选择公式内容，不要包含 $$ 标记。","Select the formula without the $$ markers."));
    return wrap(start,end,left + "$$\n",text,"\n$$" + right);
  }
  const callout = /^callout:(note|tip|warning|question|example|quote)(-?)$/.exec(kind);
  if (callout) {
    return wrap(start,end,left + "> [!" + callout[1] + "]" + callout[2] + "\n> ",text.replace(/\n/g,"\n> "),right);
  }
  throw new Error(t("不支持的格式操作。","This formatting action is unavailable."));
}

function tableAlignPlan(doc,range,align) {
  const invalid = () => { throw Error(t("请在源码模式下把光标放入有表头和分隔行的表格单元格中。","In Source mode, place the cursor in a table with a header and a separator row.")); };
  if (!["left","center","right","auto"].includes(align)) invalid();
  const cells = text => {
    if (/^(?:\t| {4}| {0,3}>)/.test(text)) return [];
    // Consume backslash pairs first, so \| is text but \\| starts a new cell.
    const cuts = [];
    for (const m of text.matchAll(/\\.|[|]/g)) if (m[0] === "|") cuts.push(m.index);
    if (!cuts.length) return [];
    let from = 0;
    const result = [...cuts,text.length].map(to => {
      const cell = {from,to,value:text.slice(from,to).trim()};
      from = to + 1;
      return cell;
    });
    if (!result[0].value) result.shift();
    if (!result.at(-1)?.value) result.pop();
    return result;
  };
  const head = range.head ?? range.to;
  const anchor = range.anchor ?? range.from;
  const current = doc.lineAt(head);
  const row = cells(current.text);
  if (!row.length || anchor < current.from || anchor > current.to) invalid();
  const index = Math.min(row.length-1,row.filter(c => current.from + c.to < Math.min(anchor,head)).length);
  if (anchor !== head && Math.max(anchor,head) > current.from + row[index].to) invalid();

  let top = current.number;
  while (top > 1 && cells(doc.line(top-1).text).length) top--;
  if (top >= doc.lines) invalid();
  // A pipe table shown as an example inside a fence is literal text.
  let fence = null;
  for (let i=1; i<top; i++) {
    const s = doc.line(i).text;
    if (fence) {
      if (fence.test(s)) fence = null;
    } else if (i === 1 && /^\uFEFF?---\s*$/.test(s)) {
      fence = /^(?:---|\.\.\.)\s*$/;
    } else {
      const mark = s.match(/^ {0,3}(\x60{3,}|~{3,})/);
      if (mark) fence = new RegExp("^ {0,3}" + mark[1][0] + "{" + mark[1].length + ",}\\s*$");
    }
  }
  if (fence) invalid();
  for (let i=top; i<=Math.max(current.number,top+1); i++) {
    const parts = cells(doc.line(i).text);
    if (parts.length !== row.length || parts.every(c => /^:?-{2,}:?$/.test(c.value)) !== (i === top+1)) invalid();
  }
  const rule = doc.line(top+1);
  const cell = cells(rule.text)[index];
  const from = rule.from + rule.text.indexOf(cell.value,cell.from);
  const to = from + cell.value.length;
  const insert = (align === "left" || align === "center" ? ":" : "") +
    cell.value.replace(/:/g,"") + (align === "right" || align === "center" ? ":" : "");
  const map = pos => pos <= from ? pos : pos >= to ? pos + insert.length - cell.value.length : Math.min(pos,from+insert.length);
  return {changes:{from,to,insert},selection:{anchor:map(anchor),head:map(head)}};
}

function imageSizeTarget(doc,range) {
  const invalid = () => { throw Error(t("请将光标放在要调整的图片链接中，或单独一张图片所在的行。","Place the cursor inside the image link or on a line containing only that image.")); };
  const anchor = range.anchor ?? range.from, head = range.head ?? range.to;
  const line = doc.lineAt(Math.min(anchor,head));
  if (Math.max(anchor,head) > line.to) invalid();
  const text = line.text, hits = [];
  const begins = /!\[\[([^[\]]+)\]\]|!\[((?:\\.|[^\\\[\]])*)\]\(/g;
  for (const m of text.matchAll(begins)) {
    if (text[m.index-1] === "\\" || (text.slice(0,m.index).match(/\x60+/g) || []).length % 2) continue;
    const wiki = m[1] !== undefined, label = m[1] ?? m[2];
    let end = m.index + m[0].length;
    let url = label.split("|")[0].replace(/\\$/,"");
    if (!wiki) {
      // Keep the complete Markdown destination untouched, including balanced parentheses.
      const start = end;
      let depth = 1;
      while (end < text.length && depth) {
        const ch = text[end++];
        if (ch === "\\") end++;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
      if (depth) invalid();
      url = text.slice(start,end-1).trim().replace(/\s+(?:"[^"]*"|'[^']*')$/,"").replace(/^<(.+)>$/,"$1");
    }
    const path = url.split(/[?#]/)[0].trim();
    const image = /\.(?:png|jpe?g|gif|bmp|webp|svg|avif|apng|ico)$/i.test(path);
    const remote = !wiki && (/^data:image\//i.test(url) ||
      (/^https?:\/\/\S+/i.test(url) && !/\.[a-z0-9]+$/i.test(path.replace(/^https?:\/\/[^/]+/i,""))));
    const inside = Math.min(anchor,head) >= line.from+m.index && Math.max(anchor,head) <= line.from+end;
    if (!image && !remote) {
      if (inside) invalid();
      continue;
    }
    hits.push({label,inside,to:line.from + m.index + (wiki ? 3 : 2) + label.length});
  }
  const matches = hits.filter(hit => hit.inside);
  if (matches.length !== 1 && hits.length !== 1) invalid();
  const {label,to} = matches[0] || hits[0];
  const size = label.match(/(\\?\|)(\d+)(?:x(\d+))?$/i);
  const from = to - (size?.[0].length || 0);
  const pipe = size?.[1] || (/^\s*\|/.test(text) ? "\\|" : "|");
  return {
    width:size?.[2] || "", height:size?.[3] || "",
    plan(width,height) {
      width = String(width ?? "").trim();
      height = String(height ?? "").trim();
      if ((height && !width) || [width,height].some(n => n && !/^[1-9]\d*$/.test(n))) {
        throw Error(t("请填写正整数宽度，留空高度可等比缩放。清空两项可恢复原尺寸。","Enter a positive whole number for the width. Leave the height blank to keep the aspect ratio. Clear both fields to restore the original size."));
      }
      const insert = width ? pipe + width + (height ? "x" + height : "") : "";
      const map = pos => pos < from ? pos : pos >= to ? pos + insert.length - (to-from) : from+insert.length;
      return {changes:{from,to,insert},selection:{anchor:map(anchor),head:map(head)}};
    }
  };
}

// Optional HTML styling is limited to a single plain-text run. Only edit
// an existing span when its styles match the exact format generated here.
const STYLE_OPTIONS = {
  "color":/^#[a-f0-9]{6}$/,
  "background-color":/^#[a-f0-9]{6}55$/,
  "font-size":/^(?:85|110|125|150|175|200)%$/,
  "font-weight":/^bold$/,
  "font-style":/^italic$/,
  "text-decoration":/^underline$/,
  "vertical-align":/^(?:super|sub)$/
};
function styleRules(style) {
  return Object.entries(STYLE_OPTIONS).filter(([k,re]) => re.test(style[k] || ""))
    .map(([k]) => k + ": " + style[k]).join("; ");
}
function styleTarget(doc,range) {
  const line = doc.lineAt(range.from);
  if (range.to > line.to) throw Error(t("请在同一行内选择文字。","Select text on a single line."));
  for (const m of line.text.matchAll(/<span style="([^"]+)">([^<]+)<\/span>/g)) {
    const from = line.from + m.index, to = from + m[0].length;
    const start = from + m[0].indexOf(">") + 1;
    if ((range.from < start || range.to > start+m[2].length) && (range.from !== from || range.to !== to)) continue;
    const style = Object.fromEntries(m[1].split("; ").map(s => s.split(": ")));
    if (styleRules(style) !== m[1]) throw Error(t("这段文字已有其他 HTML 样式，请在源码中编辑。","This text already has other HTML styles. Edit them in Source mode."));
    return {from,to,text:m[2],style};
  }
  const text = doc.sliceString(range.from,range.to);
  return {from:range.from,to:range.to,text,style:null};
}
function ensurePlainText(target) {
  if (!target.text.trim()) throw Error(t("请先选中一段文字。","Select some text first."));
  if (/[<>\x60]|\[\[|\]\(|\*\*|~~|==|%%/.test(target.text)) {
    throw Error(t("请选择纯文字，不要包含链接、代码或已有的格式标记。","Select plain text without links, code, or formatting marks."));
  }
}
function stylePlan(target,style) {
  const rules = styleRules(style);
  const prefix = rules ? '<span style="' + rules + '">' : "";
  return editPlan(target.from,target.to,prefix+target.text+(rules ? "</span>" : ""),
    prefix.length,prefix.length+target.text.length);
}

class TextStyleDialog extends Modal {
  constructor(app,target,submit) {
    super(app);
    this.target = target;
    this.style = {...target.style};
    this.submit = submit;
  }
  onOpen() {
    this.setTitle(t("文字样式","Text style"));
    const el = this.contentEl;
    el.addClass("sj-style-dialog");
    const preview = el.createDiv({cls:"sj-style-preview"}).createSpan({text:this.target.text});
    const refresh = () => { preview.style.cssText = styleRules(this.style); };
    const fields = el.createDiv();
    const draw = () => {
      fields.empty();
      for (const [key,name] of [["color",t("文字颜色","Text color")],["background-color",t("高亮底色","Highlight")]]) {
        const group = fields.createDiv({cls:"sj-swatches"});
        group.createSpan({text:name});
        for (const [label,value] of [[t("默认","Default"),""],[t("灰","Gray"),"#828894"],[t("红","Red"),"#e35454"],[t("橙","Orange"),"#e17d28"],
            [t("黄","Yellow"),"#dca515"],[t("绿","Green"),"#24976b"],[t("蓝","Blue"),"#4285dc"],[t("紫","Purple"),"#9761dc"]]) {
          const val = value && key === "background-color" ? value + "55" : value;
          const swatch = group.createEl("button",{attr:{type:"button","aria-label":name+" · "+label,
            title:label,"aria-pressed":String((this.style[key] || "") === val)}});
          if (value) swatch.style.setProperty("--sj-swatch",value);
          else setIcon(swatch,"ban");
          swatch.onclick = () => {
            this.style[key] = val;
            for (const b of group.querySelectorAll("button")) b.setAttr("aria-pressed",String(b === swatch));
            refresh();
          };
        }
      }
      new Setting(fields).setName(t("字号","Font size")).addDropdown(select => {
        select.addOption("",t("跟随正文","Body text"));
        for (const pct of [85,110,125,150,175,200]) select.addOption(pct+"%",pct+"%");
        select.setValue(this.style["font-size"] || "").onChange(v => { this.style["font-size"] = v; refresh(); });
      });
      new Setting(fields).setName(t("位置","Position")).addDropdown(select => {
        select.addOption("",t("正常","Normal")).addOption("super",t("上标","Superscript")).addOption("sub",t("下标","Subscript"));
        select.setValue(this.style["vertical-align"] || "").onChange(v => { this.style["vertical-align"] = v; refresh(); });
      });
      const row = fields.createDiv({cls:"sj-style-switches"});
      for (const [key,value,label] of [["font-weight","bold",t("加粗","Bold")],["font-style","italic",t("斜体","Italic")],["text-decoration","underline",t("下划线","Underline")]]) {
        const btn = row.createEl("button",{text:label,attr:{type:"button","aria-pressed":String(!!this.style[key])}});
        btn.style.setProperty(key,value);
        btn.onclick = () => {
          this.style[key] = this.style[key] ? "" : value;
          btn.setAttr("aria-pressed",String(!!this.style[key]));
          refresh();
        };
      }
      refresh();
    };
    draw();
    el.createDiv({cls:"sj-tools-desc",text:t("样式会以 HTML 写入所选文字。再次打开可修改或还原，阅读视图中可看排版效果。","Styles are saved as HTML in your note. Reopen this dialog to change or reset them. Switch to Reading view to see the result.")});
    const foot = el.createDiv({cls:"modal-button-container"});
    button(foot,t("还原样式","Reset style"),() => { this.style = {}; draw(); });
    button(foot,t("取消","Cancel"),() => this.close());
    button(foot,t("应用","Apply"),() => {
      this.close();
      this.submit(stylePlan(this.target,this.style));
    },{cls:"mod-cta"});
  }
  onClose() { this.contentEl.empty(); }
}

class ImageSizeDialog extends Modal {
  constructor(app,target,submit) { super(app); this.target = target; this.submit = submit; }
  onOpen() {
    this.setTitle(t("调整图片尺寸","Resize image"));
    const form = this.contentEl.createEl("form",{cls:"sj-style-dialog"});
    const row = form.createDiv({cls:"sj-image-dims"});
    const field = (text,value,placeholder) => {
      const label = row.createEl("label",{text});
      const input = label.createEl("input",{type:"number",attr:{placeholder,min:"1",max:"99999",step:"1"}});
      input.value = value;
      return input;
    };
    const width = field(t("宽度（像素）","Width (px)"),this.target.width,t("原始宽度","Original width"));
    const height = field(t("高度（像素）","Height (px)"),this.target.height,t("等比例","Automatic"));
    const presets = form.createDiv({cls:"sj-style-switches"});
    for (const size of ["","240","480","720","960"]) {
      button(presets,size || t("恢复原图","Original size"),() => { width.value = size; height.value = ""; });
    }
    form.createDiv({cls:"sj-tools-desc",text:t("只填宽度会等比例缩放。只更改笔记中的显示尺寸，保留原图片文件。","Enter only the width to keep the aspect ratio. This changes the display size in your note and leaves the image file untouched.")});
    const foot = form.createDiv({cls:"modal-button-container"});
    button(foot,t("取消","Cancel"),() => this.close());
    foot.createEl("button",{cls:"mod-cta",text:t("应用","Apply"),attr:{type:"submit"}});
    form.onsubmit = event => {
      event.preventDefault();
      try {
        const plan = this.target.plan(width.value,height.value);
        this.close();
        this.submit(plan);
      } catch (err) { report(err); }
    };
    width.focus();
    width.select();
  }
  onClose() { this.contentEl.empty(); }
}

function copiedFormat(doc,range) {
  const target = styleTarget(doc,range);
  if (target.style) return {style:target.style};
  const markers = ["highlight","strike","bold","italic","code"].filter(key => inlineSpan(doc,range,key));
  if (!markers.length) throw Error(t("请将光标放在加粗、斜体、高亮、删除线、行内代码或自定义样式的文字里。","Place the cursor in bold, italic, highlighted, struck-through, or styled text, or in inline code."));
  return {markers};
}

function paintFormat(doc,range,brush) {
  if (!brush) throw Error(t("请先用格式刷复制格式。","Copy formatting with the format painter first."));
  const target = styleTarget(doc,range);
  ensurePlainText(target);
  if (target.style && range.from !== range.to && doc.sliceString(range.from,range.to) !== target.text &&
      (range.from !== target.from || range.to !== target.to)) throw Error(t("请选择这段样式的完整文字。","Select the entire styled text."));
  if (brush.style) return stylePlan(target,brush.style);
  const keys = brush.markers.filter(id => target.style || !inlineSpan(doc,range,id));
  if (!keys.length) throw Error(t("选中文字已使用相同的格式。","The selection already has this formatting."));
  const left = keys.map(id => INLINE[id]).join("");
  const right = keys.reverse().map(id => INLINE[id]).join("");
  return editPlan(target.from,target.to,left+target.text+right,left.length,left.length+target.text.length);
}

// Searchable menu with quick pinning. Overflow keeps the user's toolbar order.
class MoreTools {
  constructor(panel) {
    const {toolbar,more} = panel;
    const doc = more.ownerDocument;
    const win = doc.defaultView;
    const box = doc.body.createDiv({cls:"sj-tools-popup",attr:{role:"dialog","aria-label":t("更多格式","More formatting options")}});
    this.box = box;
    this.panel = panel;
    this.scope = new win.AbortController();
    const signal = this.scope.signal;
    more.setAttr("aria-expanded","true");
    const anchor = more.getBoundingClientRect();
    const position = () => {
      const width = Math.min(300,win.innerWidth-16);
      box.style.width = width + "px";
      box.style.left = Math.max(8,Math.min(anchor.right-width,win.innerWidth-width-8)) + "px";
      const above = anchor.top > win.innerHeight-anchor.bottom && win.innerHeight-anchor.bottom < 340;
      box.style[above ? "bottom" : "top"] = (above ? win.innerHeight-anchor.top+5 : anchor.bottom+5) + "px";
      box.style.maxHeight = Math.max(140,Math.min(470,(above ? anchor.top : win.innerHeight-anchor.bottom)-14)) + "px";
    };
    position();
    const search = box.createDiv({cls:"sj-tools-find"});
    setIcon(search.createSpan(),"search");
    const input = search.createEl("input",{type:"text",attr:{placeholder:t("搜索格式与命令","Search tools and commands"),"aria-label":t("搜索格式与命令","Search tools and commands"),spellcheck:"false"}});
    const list = box.createDiv({cls:"sj-tools-options"});
    const {bar,menu} = toolbar.layout;
    const overflow = bar.filter(key => panel.controls.get(key)?.hidden);
    const render = () => {
      const query = input.value.trim().toLocaleLowerCase();
      list.empty();
      const groups = query ? [[t("搜索结果","Search results"),[...menu,...bar]]] :
        [[t("折叠的工具栏按钮","Toolbar overflow"),overflow],[overflow.length ? t("更多操作","More actions") : "",menu]];
      for (const [label,keys] of groups) {
        if (!keys.length) continue;
        if (!query && label) list.createDiv({cls:"sj-tools-caption",text:label});
        for (const key of keys) {
          const item = describeTool(toolbar.app,key);
          if (query && !(item.label + " " + key).toLocaleLowerCase().includes(query)) continue;
          const pinned = bar.includes(key);
          const row = list.createDiv({cls:"sj-tools-option"});
          const run = row.createEl("button",{cls:"sj-tools-run",attr:{type:"button",title:item.label}});
          run.onmousedown = ev => ev.preventDefault();
          toolIcon(run.createSpan({cls:"sj-tool-icon"}),item.icon);
          run.createSpan({cls:"sj-tool-name",text:item.label});
          if (TOOL_POPUPS.has(key)) setIcon(run.createSpan({cls:"sj-tool-icon"}),"chevron-right");
          run.onclick = () => { this.hide(); panel.act(key); };
          const pin = button(row,pinned ? t("移到更多菜单","Move to More") : t("固定到工具栏","Pin to toolbar"),() => {
            this.hide();
            toolbar.move(key,pinned ? "menu" : "bar");
          },{cls:"sj-tool-btn sj-tools-pin",icon:pinned ? "pin-off" : "pin",iconOnly:true});
          pin.onmousedown = ev => ev.preventDefault();
        }
      }
      if (!list.childElementCount) list.createDiv({cls:"sj-tools-empty",text:query ? t("没有匹配的操作","No matching actions") : t("从自定义设置中添加操作","Customize the toolbar to add actions.")});
      list.scrollTop = 0;
    };
    input.oninput = render;
    render();
    const footer = box.createDiv({cls:"sj-tools-foot"});
    button(footer,t("自定义工具栏","Customize toolbar"),() => { this.hide(); toolbar.customize(); },
      {cls:"sj-tools-text",icon:"sliders-horizontal"});
    box.onkeydown = event => {
      if (event.isComposing) return;
      if (event.key === "Enter" && event.target === input) {
        event.preventDefault();
        list.querySelector(".sj-tools-run")?.click();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const buttons = [...list.querySelectorAll(".sj-tools-run")];
        const at = buttons.indexOf(event.target);
        const index = event.key === "ArrowDown" ? at+1 : at < 0 ? buttons.length-1 : at-1;
        (buttons[index] || input).focus();
      }
    };
    const outside = ev => {
      if (!box.contains(ev.target) && !more.contains(ev.target)) this.hide();
    };
    doc.addEventListener("pointerdown",outside,{capture:true,signal});
    doc.addEventListener("focusin",outside,{capture:true,signal});
    doc.addEventListener("keydown",e => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        this.hide();
        more.focus();
      }
    },{capture:true,signal});
    win.addEventListener("resize",() => this.hide(),{signal});
    if (doc.activeElement === more) input.focus();
  }
  hide() {
    this.scope.abort();
    this.box.remove();
    this.panel.more.setAttr("aria-expanded","false");
    if (this.panel.menu === this) this.panel.menu = null;
  }
}

class FormatPanel {
  constructor(toolbar,view) {
    this.toolbar = toolbar;
    this.view = view;
    this.top = true;
    this.dom = view.dom.ownerDocument.createElement("div");
    this.dom.className = "sj-format";
    this.dom.setAttr("role","toolbar");
    this.controls = new Map();
    this.buildButtons();
    toolbar.panels.add(this);

    this.dom.onkeydown = event => {
      if (event.key === "Escape") {
        event.preventDefault();
        this.view.focus();
        return;
      }
      if (!["ArrowLeft","ArrowRight","Home","End"].includes(event.key)) return;
      event.preventDefault();
      const all = [...this.controls.values()].filter(el => !el.hidden && !el.disabled);
      const index = all.indexOf(event.target);
      const next = event.key === "Home" ? 0 : event.key === "End" ? all.length-1 :
        (index + (event.key === "ArrowLeft" ? -1 : 1) + all.length) % all.length;
      all[next]?.focus();
    };
  }

  buildButtons() {
    this.dom.setAttr("aria-label",t("Markdown 格式工具栏","Markdown formatting toolbar"));
    this.menu?.hide();
    this.controls.clear();
    this.dom.empty();
    let group;
    for (const key of this.toolbar.layout.bar) {
      const item = describeTool(this.toolbar.app,key);
      const btn = this.control(key,item.label,item.icon);
      if (item.needsLabel) {
        // A short label distinguishes several pinned commands without their own icons.
        const name = item.label.split(/[:：]/).pop().trim() || item.label;
        btn.setText(Array.from(name).slice(0,2).join(""));
        btn.addClass("sj-f-label");
      }
      if (group !== undefined && group !== item.group) btn.addClass("sj-f-start");
      if (item.unavailable) btn.addClass("sj-tool-offline");
      group = item.group;
    }
    this.more = this.control("more",t("更多格式与设置","More tools and settings"),"ellipsis");
    this.control("hide",t("隐藏工具栏","Hide toolbar"),"panel-top-close").addClass("sj-f-hide");
    this.fit();
    this.reflect();
  }

  control(key,label,icon) {
    const btn = this.dom.createEl("button",{attr:{type:"button","aria-label":label}});
    toolIcon(btn,icon);
    setTooltip(btn,label,{placement:"bottom"});
    if (TOOL_POPUPS.has(key)) btn.setAttr("aria-haspopup",key === "more" ? "dialog" : "menu");
    btn.onmousedown = event => event.preventDefault();
    btn.oncontextmenu = event => {
      event.preventDefault();
      event.stopPropagation();
      this.arrange(key,event);
    };
    btn.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      this.act(key);
    };
    this.controls.set(key,btn);
    return btn;
  }

  mount() {
    this.observer = new ResizeObserver(([entry]) => {
      if (!entry || this.closed) return;
      if (this.width !== entry.contentRect.width) this.menu?.hide();
      this.width = entry.contentRect.width;
      this.fit();
    });
    this.observer.observe(this.dom);
  }
  fit() {
    // Keep More and Hide visible, including when the custom toolbar is empty.
    let used = 30 * 2 + 2;
    for (const [key,btn] of this.controls) {
      if (key === "more" || key === "hide") continue;
      used += btn.classList.contains("sj-f-start") ? 42 : 32;
      btn.hidden = used > this.width;
    }
  }
  destroy() {
    this.closed = true;
    this.toolbar.panels.delete(this);
    this.observer?.disconnect();
    this.menu?.hide();
  }
  update(update) {
    if (update.docChanged || update.selectionSet) this.reflect();
  }
  reflect() {
    const {doc,selection} = this.view.state;
    const range = selection.main;
    const parts = lineParts(doc.lineAt(range.from).text);
    const on = (key,value) => {
      const button = this.controls.get(key);
      if (!button) return;
      const active = String(Boolean(value));
      if (button.getAttribute("aria-pressed") !== active) button.setAttr("aria-pressed",active);
    };
    for (const key of Object.keys(INLINE)) if (this.controls.has(key)) on(key,inlineSpan(doc,range,key));
    for (const key of ["task","bullet","number"]) on(key,parts.type === key);
    on("quote",parts.quotes);
    on("heading",parts.heading);
  }

  arrange(key,event) {
    this.menu?.hide();
    const menu = this.menu = new Menu();
    const toolbar = this.toolbar;
    const add = (name,icon,fn) => menu.addItem(item => item.setTitle(name).setIcon(icon).onClick(fn));
    const index = toolbar.layout.bar.indexOf(key);
    if (index !== -1) {
      if (index > 0) add(t("向左移","Move left"),"arrow-left",() => toolbar.move(key,"bar",index-1));
      if (index+1 < toolbar.layout.bar.length) add(t("向右移","Move right"),"arrow-right",() => toolbar.move(key,"bar",index+1));
      add(t("移到更多菜单","Move to More"),"list-plus",() => toolbar.move(key,"menu",0));
      add(TOOLS.has(key) ? t("隐藏此按钮","Hide this button") : t("移除此命令","Remove this command"),"eye-off",() => toolbar.move(key,"hidden"));
      menu.addSeparator();
    }
    add(t("自定义工具栏…","Customize toolbar…"),"sliders-horizontal",() => toolbar.customize());
    menu.onHide(() => { if (this.menu === menu) this.menu = null; });
    menu.showAtMouseEvent(event);
  }

  popup(key) {
    const toggleOff = key === "more" && this.menu instanceof MoreTools;
    this.menu?.hide();
    if (toggleOff) return;
    if (key === "more") {
      this.menu = new MoreTools(this);
      return;
    }
    let anchor = this.controls.get(key);
    if (!anchor || anchor.hidden) anchor = this.more;
    const rect = anchor.getBoundingClientRect();
    const menu = this.menu = new Menu();
    const add = (id,label,icon,checked) => menu.addItem(item => {
      item.setTitle(label).setIcon(icon).onClick(() => this.act(id));
      if (checked) item.setChecked(true);
    });
    if (key === "heading") {
      const {doc,selection} = this.view.state;
      const level = lineParts(doc.lineAt(selection.main.from).text).heading?.[1].length || 0;
      add("h0",t("正文","Paragraph"),"pilcrow",!level);
      for (let i=1; i<=6; i++) add("h"+i,t(["","一级标题","二级标题","三级标题","四级标题","五级标题","六级标题"][i],"Heading "+i),"heading-"+i,i === level);
    } else if (key === "callout") {
      const kinds = [["note",t("笔记","Note"),"pencil"],["tip",t("提示","Tip"),"lightbulb"],["warning",t("警告","Warning"),"triangle-alert"],
        ["question",t("问题","Question"),"circle-help"],["example",t("示例","Example"),"list"],["quote",t("摘录","Quote"),"quote"]];
      for (const [id,name,icon] of kinds) add("callout:"+id,name,icon);
      menu.addSeparator();
      for (const [id,name] of kinds) add("callout:"+id+"-",t("折叠","Collapsed ")+name,"chevron-right");
    } else if (key === "brush") {
      add("brushCopy",t("复制文字格式","Copy formatting"),"pipette");
      if (this.toolbar.brush) {
        add("brushApply",this.toolbar.brush.style ? t("应用格式（HTML）","Apply formatting (HTML)") : t("应用已复制的格式","Apply copied formatting"),"paintbrush");
        add("brushClear",t("清空格式刷","Clear format painter"),"eraser");
      }
    } else if (key === "align") {
      add("align:left",t("当前列左对齐","Align column left"),"align-left");
      add("align:center",t("当前列居中","Center column"),"align-center");
      add("align:right",t("当前列右对齐","Align column right"),"align-right");
      add("align:auto",t("恢复默认对齐（源码）","Reset alignment (Source mode)"),"rotate-ccw");
    }
    anchor.setAttr("aria-expanded","true");
    menu.onHide(() => {
      anchor.setAttr("aria-expanded","false");
      if (this.menu === menu) this.menu = null;
    });
    menu.showAtPosition({x:rect.left,y:rect.bottom+4},this.dom.ownerDocument);
  }

  // Commands act on the active editor. Fail closed if another split has focus.
  runCommand(id,info,required = false) {
    const app = this.toolbar.app;
    const command = lookupCommand(app,id);
    if (!command || !app.commands?.executeCommandById) {
      if (required) throw Error(t("命令暂不可用，请检查对应插件是否已启用。","Command unavailable. Check that its plugin is enabled."));
      return false;
    }
    if (app.workspace.activeEditor?.editor !== info.editor) {
      if (required) throw Error(t("请先在这篇笔记中放置光标，再执行命令。","Place the cursor in this note before running the command."));
      return false;
    }
    if (command.checkCallback && !command.checkCallback(true)) throw Error(t("当前位置不能执行「"+command.name+"」。","Cannot run “"+command.name+"” here."));
    if (app.commands.executeCommandById(id) === false) throw Error(t("未能执行「"+command.name+"」。","Could not run “"+command.name+"”."));
    return true;
  }

  act(key) {
    if (this.closed) return;
    try {
      const view = this.view;
      const {doc,selection,readOnly} = view.state;
      const info = view.state.field(editorInfoField,false);
      if (TOOL_POPUPS.has(key)) return this.popup(key);
      if (key === "hide") {
        this.menu?.hide();
        this.toolbar.setEnabled(false);
        new Notice(t("工具栏已隐藏。右键单击笔记正文可重新显示。","Toolbar hidden. Right-click in the editor to show it again."),3500);
        return;
      }
      if (readOnly || !info?.editor || !info.file) return;
      if (view.composing) return;
      // Focusing the main CodeMirror document ends a live-preview table edit.
      const inCell = info.editor.inTableCell === true;
      if (!inCell) view.focus();
      if (key.startsWith(COMMAND_PREFIX)) return this.runCommand(key.slice(COMMAND_PREFIX.length),info,true);
      if (key === "undo" || key === "redo") return info.editor[key]();
      if (key.startsWith("align:") && inCell) {
        const alignment = key.slice(6);
        if (alignment === "auto") throw Error(t("请切换到源码模式，选中目标列后恢复默认对齐。","Switch to Source mode and select a column to reset its alignment."));
        return this.runCommand("editor:table-col-align-" + alignment,info,true);
      }
      let native = NATIVE_ACTIONS[key];
      if (/^h[0-6]$/.test(key)) native = "set-heading-" + key[1];
      if (key === "table" && selection.main.empty && !inCell) native = "insert-table";
      if (key === "clearFormat" && !inCell && selection.main.empty) throw Error(t("请先选中需要清除格式的文字。","Select the text to clear formatting from."));
      if (native && this.runCommand("editor:" + native,info,key === "clearFormat")) return;
      if (inCell) throw Error(t("请把光标移到表格外再执行这项操作。","Move the cursor outside the table first."));
      if (EDITOR_ACTIONS.has(key)) return info.editor.exec(key);
      if (selection.ranges.length !== 1) {
        new Notice(t("请先保留一个选区，可以一次选中多行。","Use a single selection. It can span multiple lines."));
        return;
      }
      const range = selection.main;
      if (key === "textStyle" || key === "imageSize") {
        const file = info.file;
        const submit = plan => {
          if (this.closed || view.state.doc !== doc || view.state.readOnly ||
              view.state.field(editorInfoField,false)?.file !== file) {
            new Notice(t("笔记已切换或修改，请重新选择要编辑的内容。","The active note or its contents changed. Select the text again."));
            return;
          }
          this.apply(plan);
        };
        if (key === "imageSize") return new ImageSizeDialog(this.toolbar.app,imageSizeTarget(doc,range),submit).open();
        const target = styleTarget(doc,range);
        ensurePlainText(target);
        return new TextStyleDialog(this.toolbar.app,target,submit).open();
      }
      if (key === "brushCopy") {
        this.toolbar.brush = copiedFormat(doc,range);
        new Notice(t("格式已复制。选中目标文字，再用格式刷应用。","Formatting copied. Select the text and use the format painter to apply it."),3000);
        return;
      }
      if (key === "brushClear") {
        this.toolbar.brush = null;
        new Notice(t("已清空格式刷","Format painter cleared"),1500);
        return;
      }
      if (key === "brushApply") return this.apply(paintFormat(doc,range,this.toolbar.brush));
      if (["link","wiki","attach","embed","sectionLink"].includes(key)) {
        const file = info.file;
        const text = doc.sliceString(range.from,range.to);
        if (text.includes("\n")) {
          new Notice(t("请选择一行内的文字作为链接名称。","Select text on one line for the link label."));
          return;
        }
        const insert = value => {
          if (this.closed || view.state.doc !== doc || view.state.readOnly ||
              view.state.field(editorInfoField,false)?.file !== file) {
            new Notice(t("原笔记已切换或修改，请重新插入链接。","The active note or its contents changed. Insert the link again."));
            return;
          }
          this.apply(editPlan(range.from,range.to,value,value.length));
        };
        const app = this.toolbar.app;
        const picker = key === "link" ? new WebLinkDialog(app,text,insert) :
          new LinkFilePicker(app,file.path,key,text,insert);
        return picker.open();
      }
      if (Object.hasOwn(INLINE,key)) return this.apply(inlinePlan(doc,range,key));
      if (["table","divider","fence"].includes(key)) return this.apply(insertBlock(doc,range,key));
      if (key.startsWith("align:")) return this.apply(tableAlignPlan(doc,range,key.slice(6)));
      if (key.startsWith("callout:") || ["mermaid","mathBlock","footnote","comment"].includes(key)) {
        return this.apply(advancedBlockPlan(doc,range,key));
      }
      if (["bullet","task","number","quote"].includes(key) || /^h[0-6]$/.test(key)) this.apply(linePlan(doc,range,key));
    } catch (err) { report(err); }
  }

  apply(plan) {
    this.view.dispatch({...plan,scrollIntoView:true,userEvent:"input.format"});
    this.view.focus();
  }
}

// JotElm privacy start
// A local UI guard only. Never writes to the protected folder or changes vault settings.

const privacyByApp = new WeakMap();
const GUARD_KEY = "roadmap-journal:folder-privacy-v1";
const SPACE_VIEW = "roadmap-journal-private-space";
const insideFolder = (path,root) => path === root || path.startsWith(root + "/");
const hiddenPath = (app,path) => privacyByApp.get(app)?.locked(path) || "";
function checkAccess(app,path) {
  if (hiddenPath(app,path)) throw Error(t("请先在左侧解锁文件夹。","Unlock the folder in the file explorer first."));
}

async function accessCode(password,salt) {
  const key = await crypto.subtle.importKey("raw",new TextEncoder().encode(password),"PBKDF2",false,["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({name:"PBKDF2",hash:"SHA-256",iterations:600000,
    salt:Uint8Array.from(atob(salt),c=>c.charCodeAt(0))},key,256);
  return btoa(String.fromCharCode(...new Uint8Array(bits)));
}

class FolderPrivacy extends Component {
  constructor(plugin) {
    super();
    this.plugin=plugin;
    this.app=plugin.app;
    const saved=this.app.loadLocalStorage(GUARD_KEY) || {};
    this.rules=new Map((Array.isArray(saved.rules)?saved.rules:[]).filter(r=>r?.path && r.salt && r.hash).map(r=>[r.path,r]));
    this.minutes=[0,5,15,30].includes(saved.minutes)?saved.minutes:5;
    this.unlocked=new Set();
    this.spaces=new Set();
    this.covers=new Map();
    this.trees=new Map();
    this.popups=new Set();
    this.touched=Date.now();
    this.epoch=0;
  }
  persist(rules=this.rules,minutes=this.minutes) {
    this.app.saveLocalStorage(GUARD_KEY,{minutes,rules:[...rules.values()]});
    this.rules=rules;
    this.minutes=minutes;
  }
  locked(path) {
    if (!path) return "";
    const encrypted=this.encryption?.pathFor(path);
    if (encrypted && (!this.encryption.sessions.has(encrypted) || this.encryption.busy===encrypted)) return encrypted;
    if (!this.rules.size) return "";
    let root="";
    for (const part of path.split("/")) {
      root=root?root+"/"+part:part;
      if (this.rules.has(root) && !this.unlocked.has(root)) return root;
    }
    return "";
  }
  async apply(path,mode,current,password,valid=()=>true) {
    const rule=this.rules.get(path), epoch=this.epoch;
    if (!path || path==="/" || !["unlock","set","change","remove"].includes(mode) ||
      (mode==="set")===Boolean(rule)) throw Error(t("文件夹状态已变化，请重新操作。","The folder state changed. Try again."));
    const parent=this.locked(path);
    if (parent && parent!==path) throw Error(t("请先解锁上级文件夹。","Unlock the parent folder first."));
    if (rule && (!current || await accessCode(current,rule.salt)!==rule.hash)) throw Error(t("密码不正确。","Incorrect password."));
    const next=new Map(this.rules);
    if (mode==="set" || mode==="change") {
      if (!password || password.trim().length<4) throw Error(t("访问密码至少 4 位。","Use at least 4 characters for the access password."));
      const salt=btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
      next.set(path,{path,salt,hash:await accessCode(password,salt)});
    } else if (mode==="remove") next.delete(path);
    if (epoch!==this.epoch || !valid()) throw Error(t("操作已取消，请重试。","Action canceled. Try again."));
    this.epoch++;
    if (mode==="unlock") {
      this.unlocked.add(path);
      this.touched=Date.now();
      this.refresh(path);
    } else {
      this.persist(next);
      this.lock(path);
    }
  }
  lock(path="") {
    this.epoch++;
    const encrypted=this.encryption;
    if (path && encrypted?.roots.has(path)) return encrypted.lock(path).catch(report);
    const closing=encrypted?.sessions.size?encrypted.lock().catch(report):null;
    const folderChange=Boolean(path || this.unlocked.size);
    for (const p of this.unlocked) if (!path || insideFolder(p,path)) this.unlocked.delete(p);
    for (const v of this.spaces) if (!path || insideFolder(v.file?.path || "",path)) v.seal();
    if (folderChange) this.refresh(path);
    else this.sync();
    return closing;
  }
  relocate(from,to) {
    if (!from || !this.rules.size) return;
    const next=new Map(this.rules);
    let changed=false;
    for (const [p,r] of this.rules) {
      if (!insideFolder(p,from)) continue;
      next.delete(p);
      this.unlocked.delete(p);
      if (to) {
        const path=to+p.slice(from.length);
        next.set(path,{...r,path});
      }
      changed=true;
    }
    if (changed) this.persist(next);
    if (changed || this.locked(from) || this.locked(to)) {
      this.epoch++;
      this.refresh();
    }
  }
  request(path,mode,after) {
    if (this.dialog) return;
    const folder=this.app.vault.getAbstractFileByPath(path);
    if (!(folder instanceof TFolder)) return;
    if (this.encryption?.roots.has(path)) return this.cipherDialog(folder,"unlock",after);
    const titles={set:t("设置访问密码","Set access password"),unlock:t("解锁文件夹","Unlock folder"),change:t("修改访问密码","Change access password"),remove:t("移除访问密码","Remove access password")};
    const dialog=new PrivacyPrompt(this.app,{
      title:titles[mode],label:path,current:mode!=="set",fresh:mode==="set" || mode==="change",
      hint:mode==="unlock"?"": t("仅在本机防误看，不加密文件。系统文件管理器、Obsidian 原生搜索及其他插件仍可能显示内容。","This only hides files on this device. Files remain unencrypted and may still appear in your file manager, Obsidian search, and other plugins."),
      action:{set:t("设置并锁定","Set password and lock"),unlock:t("解锁","Unlock"),change:t("更新并锁定","Update and lock"),remove:t("移除密码","Remove password")}[mode],
      submit:async (old,pw,alive)=>{
        await this.apply(path,mode,old,pw,()=>alive() && this.app.vault.getAbstractFileByPath(path)===folder);
        if (mode==="unlock") after?.();
        else new Notice(mode==="remove"?t("已移除访问密码","Access password removed"):t("文件夹已锁定","Folder locked"));
      }
    });
    this.dialog=dialog;
    dialog.done=()=>{ this.dialog=null; };
    dialog.open();
  }
  cipherDialog(folder,mode,after) {
    if (this.dialog) return;
    const enc=this.encryption;
    const path=folder.path;
    const creating=mode==="encrypt",remove=mode==="decrypt",change=mode==="change";
    const title={encrypt:t("加密文件夹","Encrypt folder"),unlock:t("解锁加密文件夹","Unlock encrypted folder"),change:t("修改加密密码","Change encryption password"),decrypt:t("永久解除加密","Remove encryption permanently")}[mode];
    let meter;
    const count=enc.files(path).length;
    const hint=creating?
      t("原地加密此目录及子目录中 Obsidian 识别的文件和附件。文件名仍可见。隐藏文件、目录外附件、历史版本和缓存不受保护。请保留 JotElm.folderkey，勿直接编辑密文。","Encrypt the files and attachments Obsidian recognizes in this folder and its subfolders, in place. File names remain visible. Hidden files, external attachments, version history, and caches stay unprotected. Keep JotElm.folderkey and never edit encrypted files directly."):
      remove?t("将全部密文恢复成普通文件并移除密钥。之后新增文件也不再加密。","This restores all encrypted files to plain text and removes the key. New files will no longer be encrypted."):
      change?t("新密码至少 10 位。请重新备份整个文件夹，旧备份仍可用旧密码打开。","Use at least 10 characters. Back up the entire folder again. Old backups still use the previous password."):
      (enc.alerted.has(path)?t("上次转换未完成或检测到明文，请保持备份。","The last conversion was interrupted or unencrypted data was found. Keep your backup. "):"")+t("解锁后 Obsidian 可读取内容，磁盘上的原文件仍是密文。新放入的明文会一并加密。","After unlocking, Obsidian can read the files while they remain encrypted on disk. Newly added unencrypted files will also be encrypted.");
    const dlg=new PrivacyPrompt(this.app,{
      title,label:path+" · "+count+t(" 个文件",count===1?" file":" files"),current:!creating,fresh:creating || change,
      folderCipher:true,danger:remove,hint,
      extra:form=>{
        if (creating || remove) {
          const label=form.createEl("label",{cls:"sj-space-copy"});
          label.createEl("input",{attr:{type:"checkbox",required:""}});
          label.createSpan({text:creating?t("已备份原件并暂停同步，明白忘记密码无法恢复","I backed up the originals, paused sync, and understand that a lost password cannot be recovered."):t("已备份，确认恢复为明文","I have a backup and want to restore unencrypted files.")});
        }
        meter=form.createDiv({cls:"sj-lock-hint",attr:{"aria-live":"polite"}});
      },
      action:creating?t("确认加密","Encrypt and lock"):remove?t("恢复明文","Restore unencrypted files"):change?t("更新密码","Update password"):t("解锁","Unlock"),
      submit:async (old,pw,alive)=>{
        meter.setText(t("正在验证，请保持窗口打开…","Verifying… Keep this window open."));
        try {
          await enc.configure(folder,mode,old,pw,alive,(i,n)=>meter.setText(t("正在核对文件 ","Checking file ")+i+" / "+n));
        } finally {meter.empty();}
        if (mode==="unlock") after?.();
        else new Notice(creating?t("加密完成，已锁定文件夹。","Encryption complete. Folder locked."):remove?t("文件夹已恢复为明文。","Folder decrypted."):t("加密密码已更新。","Encryption password updated."));
      }
    });
    this.dialog=dlg;
    dlg.done=()=>{this.dialog=null;};
    dlg.open();
  }
  menu(menu,folder) {
    const p=folder.path,locked=this.locked(p);
    if (folder.isRoot()) return;
    const add=(name,icon,run)=>menu.addItem(i=>i.setTitle(name).setIcon(icon).onClick(run));
    const enc=this.encryption;
    const root=enc.pathFor(p);
    if (root) {
      const target=this.app.vault.getAbstractFileByPath(root);
      if (enc.alerted.has(root)) add(t("核对未完成的加密","Review incomplete encryption"),"triangle-alert",()=>this.cipherDialog(target,"unlock"));
      if (locked) add(t("解锁加密文件夹","Unlock encrypted folder"),"lock-open",()=>this.request(root,"unlock"));
      else add(t("立即锁定加密文件夹","Lock encrypted folder now"),"lock",()=>this.lock(root));
      if (root===p) {
        add(t("修改加密密码","Change encryption password"),"key-round",()=>this.cipherDialog(target,"change"));
        add(t("永久解除加密","Remove encryption permanently"),"shield-off",()=>this.cipherDialog(target,"decrypt"));
      }
      return;
    }
    if (locked) add(t("解锁文件夹","Unlock folder"),"lock-open",()=>this.request(locked,"unlock"));
    else if (this.rules.has(p)) add(t("立即锁定文件夹","Lock folder now"),"lock",()=>this.lock(p));
    else if (!enc.related(p)) {
      add(t("设置访问密码","Set access password"),"lock",()=>this.request(p,"set"));
      if (![...this.rules.keys()].some(x=>insideFolder(x,p) || insideFolder(p,x)))
        add(t("加密文件夹","Encrypt folder"),"shield-check",()=>this.cipherDialog(folder,"encrypt"));
    }
    if (this.rules.has(p) && (!locked || locked===p)) {
      add(t("修改访问密码","Change access password"),"key-round",()=>this.request(p,"change"));
      add(t("移除访问密码","Remove access password"),"shield-off",()=>this.request(p,"remove"));
    }
  }
  onload() {
    privacyByApp.set(this.app,this);
    this.encryption=new FolderEncryption(this);
    this.encryption.install();
    const {workspace,vault}=this.app;
    this.plugin.registerView(SPACE_VIEW,leaf=>new PrivateSpace(leaf,this));
    this.plugin.registerExtensions(["jotelm"],SPACE_VIEW);
    localizedCommand(this.plugin,{id:"private-spaces",name:() => t("打开旧版私密空间或恢复加密副本","Open a legacy private space or recover an encrypted copy"),callback:()=>new SpacePicker(this).open()});
    localizedCommand(this.plugin,{id:"privacy-lock",name:() => t("立即锁定所有文件夹和私密空间","Lock all folders and private spaces now"),callback:()=>this.lock()});
    this.registerEvent(workspace.on("file-menu",(menu,file)=>{
      if (file instanceof TFolder) this.menu(menu,file);
    }));
    for (const type of ["rename","delete"]) this.registerEvent(vault.on(type,(file,old)=>{
      if (file instanceof TFolder) this.relocate(type==="delete"?file.path:old,type==="delete"?"":file.path);
      else if (type==="rename" && (this.locked(old)||this.locked(file.path))) this.refresh();
    }));
    for (const type of ["file-open","active-leaf-change","layout-change"]) this.registerEvent(workspace.on(type,()=>this.sync()));
    workspace.onLayoutReady(()=>{if(this.plugin.live) this.sync();});
    const listen=doc=>{
      const activity=()=>{this.touched=Date.now();};
      for (const type of ["pointerdown","keydown","wheel","input"]) this.registerDomEvent(doc,type,activity,{capture:true,passive:true});
      for (const type of ["pointerdown","mousedown","click","auxclick","keydown"]) this.registerDomEvent(doc,type,e=>{
        if ((!this.rules.size && !this.encryption.roots.size) || e.button===2 || (type==="keydown" && !["Enter"," ","ArrowRight"].includes(e.key))) return;
        const row=e.target?.closest?.('.nav-folder-title[data-path],.nav-file-title[data-path]');
        const p=this.locked(row?.dataset.path);
        if (!p || !row.closest('[data-type="file-explorer"]')) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        if (type==="click" || type==="keydown" || type==="auxclick") {
          this.request(p,"unlock",()=>{
            const folder=vault.getAbstractFileByPath(p);
            if (folder instanceof TFolder) {
              this.plugin.folderBrowser.open(folder);
              if (row.isConnected && row.parentElement?.classList.contains("is-collapsed"))
                row.querySelector(".nav-folder-collapse-indicator,.collapse-icon")?.click();
            }
          });
        }
      },{capture:true});
    };
    listen(document);
    this.registerEvent(workspace.on("window-open",(_,win)=>listen(win.document)));
    this.registerInterval(window.setInterval(()=>{
      if (this.minutes && this.active() && Date.now()-this.touched>=60000*this.minutes) this.lock();
    },5000));
  }
  active() { return Boolean(this.encryption?.sessions.size) || this.unlocked.size>0 || [...this.spaces].some(v=>v.store); }
  refresh(path="") {
    for (const popup of this.popups) popup.close();
    this.sync();
    this.plugin.privacyChanged(path);
  }
  decorate(tree) {
    for (const row of tree.querySelectorAll(".nav-folder-title[data-path]")) {
      const p=row.dataset.path;
      const encrypted=this.encryption.roots.has(p);
      const pending=encrypted && this.encryption.alerted.has(p);
      const state=encrypted?(this.encryption.sessions.has(p)?"decrypted":"encrypted"):!this.rules.has(p)?"":this.unlocked.has(p)?"open":"closed";
      const closed=state==="closed" || state==="encrypted";
      row.classList.toggle("sj-guard-locked",closed);
      const badge=row.querySelector(":scope > .sj-guard-badge");
      const badgeState=pending?state+"-pending":state;
      if ((badge?.dataset.state||"")===badgeState && (!badge || badge.lang===t("zh","en"))) continue;
      badge?.remove();
      if (state) {
        const icon=row.createSpan({cls:"sj-guard-badge",attr:{"data-state":badgeState,title:pending?t("需要核对，文件夹可能含明文。请解锁以继续。","This folder may contain unencrypted files. Unlock it to review them."):(encrypted?t("文件加密 · ","Encryption · "):t("访问密码 · ","Access password · "))+(closed?t("已锁定，点击解锁","Locked. Click to unlock."):t("已解锁，右键可重新锁定","Unlocked. Right-click to lock again."))}});
        icon.lang=t("zh","en");
        setIcon(icon,pending?"triangle-alert":encrypted?(closed?"shield":"shield-check"):(closed?"lock":"lock-open"));
      }
    }
  }
  sync() {
    const ws=this.app.workspace;
    for (const nav of this.plugin.system?.navs.values() || []) nav.lockButton?.classList.toggle("sj-can-lock",this.active());
    if (!this.rules.size && !this.encryption.roots.size && !this.trees.size && !this.covers.size) return;
    const trees=new Set(), masked=new Set();
    ws.iterateAllLeaves(leaf=>{
      const view=leaf.view, el=view?.containerEl;
      if (!el) return;
      if ((this.rules.size || this.encryption.roots.size) && view.getViewType()==="file-explorer") {
        const tree=el.querySelector(".nav-files-container") || el;
        trees.add(tree);
        if (!this.trees.has(tree)) {
          const observer=new MutationObserver(()=>this.decorate(tree));
          observer.observe(tree,{childList:true,subtree:true,attributes:true,attributeFilter:["data-path"]});
          this.trees.set(tree,observer);
        }
        this.decorate(tree);
      }
      const path=view.file?.path || (leaf.isDeferred && leaf.getViewState()?.state?.file);
      const root=typeof path==="string" && this.locked(path);
      if (!root || !el.parentElement) return;
      if (view instanceof PrivateSpace && view.store && !view.sealing) view.seal();
      masked.add(el);
      const old=this.covers.get(el);
      if (old?.root===root && old.panel.isConnected && old.panel.lang===t('zh','en')) return;
      old?.panel.remove();
      const panel=el.ownerDocument.createElement("div");
      panel.className="sj-privacy-cover";
      panel.lang=t("zh","en");
      el.after(panel);
      const original=old?.original ?? el.inert;
      el.inert=true;
      el.classList.add("sj-privacy-covered");
      setIcon(panel.createSpan(),"lock");
      panel.createEl("strong",{text:t("文件夹已锁定","Folder locked")});
      button(panel,t("输入密码","Enter password"),()=>this.request(root,"unlock"),{cls:"mod-cta"});
      this.covers.set(el,{panel,root,original});
    });
    for (const [el,cover] of this.covers) if (!masked.has(el)) this.uncover(el,cover);
    for (const [tree,observer] of this.trees) if (!trees.has(tree)) this.unwatch(tree,observer);
  }
  uncover(el,cover) {
    el.inert=cover.original;
    el.classList.remove("sj-privacy-covered");
    cover.panel.remove();
    this.covers.delete(el);
  }
  unwatch(tree,observer) {
    observer.disconnect();
    for(const row of tree.querySelectorAll(".sj-guard-locked")) row.classList.remove("sj-guard-locked");
    for(const badge of tree.querySelectorAll(".sj-guard-badge")) badge.remove();
    this.trees.delete(tree);
  }
  onunload() {
    this.epoch++;
    this.encryption?.unload();
    privacyByApp.delete(this.app);
    this.dialog?.close();
    for(const view of this.spaces) view.seal();
    for(const [el,c] of this.covers) this.uncover(el,c);
    for(const [tree,o] of this.trees) this.unwatch(tree,o);
  }
}
// JotElm privacy end

// JotElm v1 uses a fixed KDF and cipher. No algorithms or costs from the file.
class PrivateStore {
  constructor(vault,file,raw,salt,key,notes) {
    Object.assign(this,{vault,file,raw,salt,key,notes});
    this.saving = false;
  }

  static encode(bytes) {
    const chunks = [];
    for (let i=0;i<bytes.length;i+=8192)
      chunks.push(String.fromCharCode(...bytes.subarray(i,i+8192)));
    return btoa(chunks.join(""));
  }

  static decode(text,length) {
    if (typeof text!=="string" || (length && text.length!==Math.ceil(length/3)*4)) throw Error();
    const bytes = Uint8Array.from(atob(text),c => c.charCodeAt(0));
    if ((length ? bytes.length!==length : bytes.length<16) || this.encode(bytes)!==text) throw Error();
    return bytes;
  }

  static copy(notes) {
    const ids = new Set();
    if (!Array.isArray(notes)) throw Error(t("私密笔记列表无效。","Invalid private note list."));
    return Array.from(notes,n => {
      if (!n || typeof n.id!=="string" || !n.id || ids.has(n.id) ||
          typeof n.title!=="string" || typeof n.body!=="string" ||
          !Number.isSafeInteger(n.updated) || n.updated<0) throw Error(t("私密笔记格式无效。","Invalid private note format."));
      ids.add(n.id);
      return {id:n.id,title:n.title,body:n.body,updated:n.updated};
    });
  }

  static async derive(password,salt) {
    if (typeof password!=="string" || !password.trim()) throw Error(t("请输入私密空间密码。","Enter the private space password."));
    const bytes = new TextEncoder().encode(password);
    try {
      const secret = await crypto.subtle.importKey("raw",bytes,"PBKDF2",false,["deriveKey"]);
      return await crypto.subtle.deriveKey(
        {name:"PBKDF2",salt,iterations:600000,hash:"SHA-256"},secret,
        {name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
    } finally { bytes.fill(0); }
  }

  static params(salt,iv) {
    const additionalData = new TextEncoder().encode("JotElm:1:"+this.encode(salt));
    return {name:"AES-GCM",iv,additionalData,tagLength:128};
  }

  static async seal(notes,key,salt) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = new TextEncoder().encode(JSON.stringify(notes));
    try {
      const encrypted = await crypto.subtle.encrypt(this.params(salt,iv),key,bytes);
      return JSON.stringify({format:"JotElm",version:1,salt:this.encode(salt),
        iv:this.encode(iv),ciphertext:this.encode(new Uint8Array(encrypted))});
    } finally { bytes.fill(0); }
  }

  static async create(vault,path,password,notes=[]) {
    if (!/\.jotelm$/i.test(path)) throw Error(t("私密空间须使用 .jotelm 扩展名。","Private spaces must use the .jotelm extension."));
    const snapshot = this.copy(notes);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await this.derive(password,salt);
    const raw = await this.seal(snapshot,key,salt);
    const file = await vault.create(path,raw);
    return new PrivateStore(vault,file,raw,salt,key,snapshot);
  }

  static async open(vault,file,password) {
    const raw = await vault.read(file);
    let salt,iv,ciphertext;
    try {
      const data = JSON.parse(raw);
      if (data?.format!=="JotElm" || data.version!==1 || Object.keys(data).length!==5) throw Error();
      salt = this.decode(data.salt,16);
      iv = this.decode(data.iv,12);
      ciphertext = this.decode(data.ciphertext);
    } catch { throw Error(t("私密空间文件损坏或版本不支持。","This private space is damaged or uses an unsupported version.")); }
    const key = await this.derive(password,salt);
    let bytes;
    try {
      bytes = new Uint8Array(await crypto.subtle.decrypt(this.params(salt,iv),key,ciphertext));
      const notes = this.copy(JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)));
      return new PrivateStore(vault,file,raw,salt,key,notes);
    } catch { throw Error(t("密码错误或私密空间文件已损坏。","Incorrect password or damaged private space.")); }
    finally { bytes?.fill(0); }
  }

  save(notes) { return this.write(notes,null); }
  async saveCopy(path,notes) {
    if (!/\.jotelm$/i.test(path)) throw Error(t("私密空间须使用 .jotelm 扩展名。","Private spaces must use the .jotelm extension."));
    if (!this.key) throw Error(t("私密空间已锁定。","Private space locked."));
    if (this.saving) throw Error(t("正在保存，请稍后重试。","Saving. Try again shortly."));
    this.saving = true;
    try {
      const raw = await PrivateStore.seal(PrivateStore.copy(notes),this.key,this.salt);
      if (!this.key) throw Error(t("私密空间已锁定，未写入。","The private space is locked. No changes were written."));
      return await this.vault.create(path,raw);
    } finally { this.saving = false; }
  }

  changePassword(newPassword) {
    if (typeof newPassword!=="string") return Promise.reject(Error(t("请输入新密码。","Enter a new password.")));
    return this.write(this.notes,newPassword);
  }

  async write(notes,password) {
    if (!this.key) throw Error(t("私密空间已锁定。","Private space locked."));
    if (this.saving) throw Error(t("正在保存，请稍后重试。","Saving. Try again shortly."));
    this.saving = true;
    try {
      const snapshot = PrivateStore.copy(notes);
      const salt = password===null ? this.salt : crypto.getRandomValues(new Uint8Array(16));
      const key = password===null ? this.key : await PrivateStore.derive(password,salt);
      const raw = await PrivateStore.seal(snapshot,key,salt);
      await this.vault.process(this.file,current => {
        if (!this.key) throw Error(t("私密空间已锁定，未写入。","The private space is locked. No changes were written."));
        if (current!==this.raw) throw Error(t("文件已在其他地方更改，未覆盖。请保留当前修改并重新打开。","The file changed elsewhere. Nothing was overwritten. Keep a copy of your edits and reopen the file."));
        return raw;
      });
      if (this.key) Object.assign(this,{raw,key,salt,notes:snapshot});
    } finally { this.saving = false; }
  }

  dispose() {
    this.key = this.salt = this.raw = null;
    this.notes = [];
  }
}

class PrivacyPrompt extends Modal {
  constructor(app,options) { super(app); this.options=options; }
  onOpen() {
    const o=this.options;
    this.live=true;
    this.setTitle(o.title);
    const form=this.contentEl.createEl("form",{cls:"sj-lock-form",attr:{autocomplete:"off"}});
    const field=(name,type,autocomplete)=>{
      const label=form.createEl("label",{text:name});
      return label.createEl("input",{attr:{type,required:"",autocomplete,spellcheck:"false"}});
    };
    if (o.label) form.createEl("strong",{text:o.label});
    o.extra?.(form,field);
    const old=o.current && field(o.fresh?t("当前密码","Current password"):t("密码","Password"),"password","current-password");
    const first=o.fresh && field(o.current?t("新密码","New password"):o.folderCipher?t("加密密码（至少 10 位）","Encryption password (at least 10 characters)"):o.space?t("空间密码（至少 10 位）","Space password (at least 10 characters)"):t("访问密码（至少 4 位）","Access password (at least 4 characters)"),"password","new-password");
    const again=o.fresh && field(t("确认密码","Confirm password"),"password","new-password");
    if (o.hint) form.createDiv({cls:"sj-lock-hint",text:o.hint});
    const error=form.createDiv({cls:"sj-lock-error",attr:{role:"alert"}});
    const foot=form.createDiv({cls:"sj-lock-actions"});
    button(foot,t("取消","Cancel"),()=>this.close(),{cls:"mod-cancel"});
    const ok=foot.createEl("button",{cls:o.danger?"mod-warning":"mod-cta",text:o.action,attr:{type:"submit"}});
    form.onsubmit=async ev=>{
      ev.preventDefault();
      if (ok.disabled) return;
      ok.disabled=true;
      error.empty();
      try {
        if (first && first.value!==again.value) throw Error(t("两次密码不一致。","Passwords do not match."));
        if (first && (o.space || o.folderCipher) && first.value.trim().length<10) throw Error(t("请使用至少 10 位的独立密码。","Use a unique password of at least 10 characters."));
        await o.submit(old?.value,first?.value,()=>this.live);
        if (this.live) this.close();
      } catch(e) {
        if (this.live) {
          error.setText(e.message || t("操作失败，请重试。","Action failed. Try again."));
          if (old) {old.value="";old.focus();}
        }
      } finally {ok.disabled=false;}
    };
    form.querySelector("input")?.focus();
  }
  onClose() {
    this.live=false;
    for (const input of this.contentEl.querySelectorAll("input")) input.value="";
    this.contentEl.empty();
    this.done?.();
  }
}

class SpacePicker extends FuzzySuggestModal {
  constructor(guard) {
    super(guard.app);
    this.guard=guard;
    this.setPlaceholder(t("查找旧版私密空间","Find a legacy private space"));
  }
  getItems() {
    const backups=this.app.loadLocalStorage("roadmap-journal:rescue") || [];
    return [...backups,...this.app.vault.getFiles().filter(f=>f.extension==="jotelm" && !this.guard.locked(f.path))];
  }
  getItemText(file) {
    return file instanceof TFile?file.path:t("恢复本机加密副本 · ","Recover local encrypted copy · ")+file.name;
  }
  async recover(backup) {
    const vault=this.app.vault;
    const file=await vault.create(t("私密空间-恢复-","Private space - recovered -")+stamp()+".jotelm",backup.raw);
    if (await vault.read(file)!==backup.raw) throw Error(t("恢复校验失败，本机副本已保留。","Recovery verification failed. The local copy was kept."));
    const key="roadmap-journal:rescue";
    this.app.saveLocalStorage(key,(this.app.loadLocalStorage(key)||[]).filter(b=>b.name!==backup.name));
    await openSpace(this.guard,file);
  }
  onChooseItem(file) {
    if (!(file instanceof TFile)) return this.recover(file).catch(report);
    openSpace(this.guard,file).catch(report);
  }
}

async function openSpace(guard,file) {
  checkAccess(guard.app,file.path);
  const ws=guard.app.workspace;
  const active=ws.getLeavesOfType(SPACE_VIEW).find(l=>l.view?.file===file);
  if (active) await ws.revealLeaf(active);
  else await ws.getLeaf("tab").openFile(file,{active:true});
}

class PrivateSpace extends FileView {
  constructor(leaf,guard) {
    super(leaf);
    this.guard=guard;
    this.generation=0;
    this.navigation=false;
  }
  getViewType() {return SPACE_VIEW;}
  getIcon() {return "vault";}
  canAcceptExtension(ext) {return ext==="jotelm";}
  async onLoadFile(file) {
    this.guard.spaces.add(this);
    this.contentEl.addClass("sj-private-space");
    this.lockedScreen(file);
  }
  async onUnloadFile() {
    this.guard.spaces.delete(this);
    await this.seal(false);
    this.contentEl.empty();
  }
  lockedScreen(file) {
    const host=this.contentEl;
    host.empty();
    const center=host.createDiv({cls:"sj-space-door"});
    setIcon(center.createSpan(),"vault");
    center.createEl("h2",{text:file.basename});
    center.createEl("p",{text:t("私密空间已锁定","Private space locked")});
    button(center,t("解锁空间","Unlock space"),()=>this.password(false),{cls:"mod-cta"});
  }
  password(change) {
    const file=this.file, gen=this.generation;
    if (!file || this.dialog || this.sealing) return;
    checkAccess(this.app,file.path);
    const dialog=new PrivacyPrompt(this.app,{
      title:change?t("修改空间密码","Change space password"):t("解锁私密空间","Unlock private space"),label:file.basename,current:true,fresh:change,space:true,
      hint:change?t("新密码至少 10 位。旧备份仍使用旧密码，请重新备份。","Use at least 10 characters and make a new backup. Old backups still use the previous password."):t("密码只在本机验证，忘记密码无法恢复。","Your password is verified locally. A lost password cannot be recovered."),
      action:change?t("保存新密码","Save new password"):t("解锁","Unlock"),submit:async (old,pw,alive)=>{
        const store=await PrivateStore.open(this.app.vault,file,old);
        if ([...this.guard.spaces].some(view=>view!==this && view.store?.file===file)) {
          store.dispose();
          throw Error(t("这个空间已在其他标签页解锁，请先锁定那个标签页。","This space is unlocked in another tab. Lock that tab first."));
        }
        if (!alive() || gen!==this.generation || this.guard.locked(file.path) || !this.guard.plugin.live) {
          store.dispose();
          return;
        }
        if (change) {
          store.dispose();
          await this.flush();
          if (!alive() || gen!==this.generation) return;
          this.writing=this.store.changePassword(pw);
          try {await this.writing;} finally {this.writing=null;}
          new Notice(t("已更新私密空间密码","Private space password updated"));
        } else {
          this.store=store;
          this.notes=store.notes.map(n=>({...n}));
          this.version=0;
          this.saved=0;
          this.guard.touched=Date.now();
          this.guard.sync();
          this.editor();
        }
      }
    });
    this.dialog=dialog;
    dialog.done=()=>{this.dialog=null;};
    dialog.open();
  }
  async flush() {
    clearTimeout(this.saveTimer);
    while (this.writing) await this.writing;
    if (!this.store || this.saved===this.version) return;
    const version=this.version,store=this.store;
    this.writing=store.save(this.notes.map(n=>({...n})));
    try {
      await this.writing;
      this.saved=version;
      if (this.saved===this.version) this.status.setText(t("已加密保存","Saved and encrypted"));
    } finally {this.writing=null;}
  }
  changed() {
    this.version++;
    this.status.setText(t("正在加密…","Encrypting…"));
    clearTimeout(this.saveTimer);
    this.saveTimer=window.setTimeout(()=>this.flush().catch(e=>{
      this.status?.setText(t("保存失败，请锁定以另存副本","Save failed. Lock to save a copy."));
      report(e);
    }),350);
  }
  seal(render=true) {
    if (this.sealing) return this.sealing;
    this.generation++;
    this.dialog?.close();
    if (!this.store) return Promise.resolve();
    const store=this.store;
    const file=store.file;
    const host=this.contentEl;
    host.empty();
    if (render) this.lockedScreen(file);
    this.sealing=(async ()=>{
      try {await this.flush();}
      catch (err) {
        // Never overwrite another device's edits. Save a separate encrypted conflict copy.
        try {
          const path=this.app.vault.getRoot();
          const copy=await store.saveCopy(notePath(path,t("私密空间-冲突副本-","Private space - conflict -")+stamp()+".jotelm"),this.notes);
          new Notice(t("未覆盖原文件，已保存加密副本：","The original was preserved. Encrypted copy saved to ")+copy.path,10000);
        } catch {
          try {
            const raw=await PrivateStore.seal(PrivateStore.copy(this.notes),store.key,store.salt);
            const key="roadmap-journal:rescue";
            this.app.saveLocalStorage(key,[...(this.app.loadLocalStorage(key)||[]),{name:stamp(),raw}]);
            new Notice(t("写入失败，已在本机暂存加密副本。打开「加密私密空间」重试恢复。","Write failed. An encrypted copy was saved locally. Open Legacy private spaces to recover it."),12000);
          } catch {
            new Notice(t("存储空间不足，最新编辑未能保存。请检查磁盘和备份。","Out of storage. Recent edits could not be saved. Check disk space and backups."),0);
          }
        }
      } finally {
        store.dispose();
        this.store=null;
        this.notes=this.status=null;
        this.sealing=null;
        if (this.guard.plugin.live) this.guard.sync();
      }
    })();
    return this.sealing;
  }
  renderLanguage() {
    if (this.sealing || !this.file) return;
    if (!this.store) return this.lockedScreen(this.file);
    const root = this.contentEl;
    // Leave the open note, cursor, pending save and search filter intact.
    const field = (selector,label,placeholder=label) => {
      const input = root.querySelector(selector);
      if (!input) return;
      input.placeholder=placeholder;
      input.setAttr("aria-label",label);
    };
    field('input[type="search"]',t("搜索私密笔记","Search private notes"));
    field(".sj-space-title",t("标题","Title"),t("未命名笔记","Untitled note"));
    field("textarea",t("正文","Body"),t("写下私密内容…","Write a private note…"));
    for (const btn of root.querySelectorAll(".sj-space-tools button")) {
      const names = [["新建私密笔记","New private note"],["修改空间密码","Change space password"],
        ["删除当前笔记","Delete current note"],["立即锁定","Lock now"]];
      const pair = names.find(n => n.includes(btn.title));
      if (!pair) continue;
      btn.title=t(...pair);
      btn.setAttr("aria-label",btn.title);
      if (btn.classList.contains("sj-space-lock")) btn.lastElementChild.setText(btn.title);
    }
    if (this.saved === this.version) this.status?.setText(t("已加密保存","Saved and encrypted"));
    root.querySelector('input[type="search"]')?.oninput?.();
  }
  editor() {
    const host=this.contentEl;
    host.empty();
    const shell=host.createDiv({cls:"sj-space-shell"});
    const nav=shell.createDiv({cls:"sj-space-nav"});
    const tools=nav.createDiv({cls:"sj-space-tools"});
    const search=tools.createEl("input",{attr:{type:"search",placeholder:t("搜索私密笔记","Search private notes"),"aria-label":t("搜索私密笔记","Search private notes"),autocomplete:"off"}});
    const list=nav.createDiv({cls:"sj-space-list"});
    const edit=shell.createDiv({cls:"sj-space-editor"});
    const bar=edit.createDiv({cls:"sj-space-tools"});
    this.status=bar.createSpan({text:t("已加密保存","Saved and encrypted"),cls:"sj-lock-hint"});
    const icon=(root,text,id,fn)=>button(root,text,fn,{cls:"clickable-icon",icon:id,iconOnly:true});
    icon(bar,t("修改空间密码","Change space password"),"key-round",()=>this.password(true));
    button(bar,t("立即锁定","Lock now"),()=>this.seal(),{cls:"sj-space-lock",icon:"lock"});
    const title=edit.createEl("input",{cls:"sj-space-title",attr:{placeholder:t("未命名笔记","Untitled note"),"aria-label":t("标题","Title"),autocomplete:"off",spellcheck:"false"}});
    const body=edit.createEl("textarea",{attr:{placeholder:t("写下私密内容…","Write a private note…"),"aria-label":t("正文","Body"),autocomplete:"off",spellcheck:"false"}});
    let current;
    const draw=()=>{
      list.empty();
      const query=search.value.trim().toLowerCase();
      for(const n of this.notes) {
        if (query && !(n.title+"\n"+n.body).toLowerCase().includes(query)) continue;
        const row=button(list,n.title || t("未命名笔记","Untitled note"),()=>choose(n),{cls:"sj-space-row"});
        row.setAttr("aria-pressed",String(n===current));
      }
      if (!list.childElementCount) list.createDiv({cls:"sj-lock-hint",text:query?t("没有匹配笔记","No matching notes"):t("点击 ＋ 新建笔记","Click + to create a note")});
    };
    const choose=n=>{
      current=n;
      title.value=n?.title || "";
      body.value=n?.body || "";
      title.disabled=body.disabled=!n;
      del.disabled=!n;
      draw();
    };
    const del=icon(bar,t("删除当前笔记","Delete current note"),"trash-2",()=>{
      if (!current || this.dialog) return;
      const dialog=this.dialog=new PrivacyPrompt(this.app,{title:t("删除这篇私密笔记？","Delete this private note?"),label:current.title || t("未命名笔记","Untitled note"),
        hint:t("删除后无法从 Obsidian 回收站恢复。","This note cannot be recovered from Obsidian’s trash."),danger:true,action:t("确认删除","Delete note"),submit:async ()=>{
          await this.flush();
          if (!this.store || !this.dialog) return;
          const kept=this.notes.filter(n=>n!==current);
          this.writing=this.store.save(kept);
          try {await this.writing;} finally {this.writing=null;}
          if (this.sealing) return;
          this.notes=kept;
          choose(this.notes[0]);
        }});
      dialog.done=()=>{this.dialog=null;};
      dialog.open();
    });
    icon(tools,t("新建私密笔记","New private note"),"plus",()=>{
      search.value="";
      this.notes.unshift({id:stamp(),title:"",body:"",updated:Date.now()});
      choose(this.notes[0]);
      title.focus();
      this.changed();
    });
    title.oninput=body.oninput=e=>{
      if (!current) return;
      current.title=title.value;
      current.body=body.value;
      current.updated=Date.now();
      if (e.target===title || search.value) draw();
      this.changed();
    };
    search.oninput=draw;
    title.onkeydown=e=>{if(e.key==="Enter" && !e.isComposing) body.focus();};
    shell.onkeydown=e=>{
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase()==="s") {
        e.preventDefault();e.stopPropagation();this.flush().catch(report);
      }
    };
    choose(this.notes[0]);
  }
}

// Folder encryption v1. One password-wrapped data key per user-selected folder.
// File names are unchanged. Obsidian's public Vault methods see plaintext only
// during an authenticated session. The underlying adapter always sees ciphertext.
const JEF_HEADER = "JotElm.folderkey";
const JEF_PART = ".jef-pending";
const JEF_PREVIOUS = "JotElm.folderkey.previous";
const JEF_MAGIC = "JotElm:folder:1:";
const jefText = s=>new TextEncoder().encode(s);
const jefString = b=>new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(b);
const jefEqual = (a,b)=>a.length===b.length && a.every((v,i)=>v===b[i]);
const jefRandom = n=>crypto.getRandomValues(new Uint8Array(n));
const jefInternal = p=>p.endsWith("/"+JEF_HEADER) || p.endsWith("/"+JEF_PREVIOUS) || p.endsWith(JEF_PART) || /\.damaged-sj-[a-f0-9]{20}\.jef-bak$/i.test(p);
const jefEncrypted = bytes=>bytes.length>=JEF_MAGIC.length && JEF_MAGIC.split("").every((c,i)=>bytes[i]===c.charCodeAt(0));
const jefKey = bytes=>crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);

class FolderCipher {
  static async wrap(password,raw,id) {
    const salt=jefRandom(16),iv=jefRandom(12);
    const wrapping=await PrivateStore.derive(password,salt);
    const packed=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:jefText(JEF_MAGIC+"key:"+id)},wrapping,raw);
    return JSON.stringify({format:"JotElm-folder",version:1,id,salt:PrivateStore.encode(salt),
      iv:PrivateStore.encode(iv),wrapped:PrivateStore.encode(new Uint8Array(packed))});
  }
  static async unlock(header,password,nextPassword) {
    let raw;
    try {
      const h=JSON.parse(header);
      if (h?.format!=="JotElm-folder" || h.version!==1) throw Error();
      PrivateStore.decode(h.id,16);
      const key=await PrivateStore.derive(password,PrivateStore.decode(h.salt,16));
      raw=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:PrivateStore.decode(h.iv,12),
        additionalData:jefText(JEF_MAGIC+"key:"+h.id)},key,PrivateStore.decode(h.wrapped,48)));
      return {id:h.id,key:await jefKey(raw),header:nextPassword?await this.wrap(nextPassword,raw,h.id):header};
    } catch {throw Error(t("密码不正确，或文件夹密钥文件损坏。","Incorrect password or damaged folder key file."));}
    finally {raw?.fill(0);}
  }
  static async create(password) {
    const raw=jefRandom(32);
    try {
      const header=await this.wrap(password,raw,PrivateStore.encode(jefRandom(16)));
      return await this.unlock(header,password);
    } finally {raw.fill(0);}
  }
  static async seal(session,bytes) {
    const iv=jefRandom(12), prefix=JEF_MAGIC+session.id+":";
    const result=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:jefText(prefix)},session.key,bytes);
    const output=jefText(prefix+PrivateStore.encode(iv)+":"+PrivateStore.encode(new Uint8Array(result)));
    if (!jefEqual(await this.open(session,output),bytes)) throw Error(t("加密回读校验失败，原文件未替换。","Encryption verification failed. The original file was preserved."));
    return output;
  }
  static async open(session,bytes) {
    try {
      const text=jefString(bytes),prefix=JEF_MAGIC+session.id+":";
      if (!text.startsWith(prefix)) throw Error();
      const parts=text.slice(prefix.length).split(":");
      if (parts.length!==2) throw Error();
      return new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:PrivateStore.decode(parts[0],12),
        additionalData:jefText(prefix)},session.key,PrivateStore.decode(parts[1])));
    } catch {throw Error(t("密文受损或属于其他文件夹，已停止。请检查备份。","Encrypted data is damaged or belongs to another folder. Operation stopped. Check your backup."));}
  }
}

class FolderEncryption {
  constructor(guard) {
    this.guard=guard;
    this.app=guard.app;
    this.vault=this.app.vault;
    this.original={};
    this.restores=[];
    this.roots=new Set();
    this.sessions=new Map();
    this.resources=new Map();
    this.queue=Promise.resolve();
    this.alerted=new Set(this.app.loadLocalStorage("roadmap-journal:pending-encryption") || []);
    this.live=true;
  }
  warn(root,pending=true) {
    if (pending===this.alerted.has(root)) return;
    if (pending) this.alerted.add(root);
    else this.alerted.delete(root);
    try {this.app.saveLocalStorage("roadmap-journal:pending-encryption",[...this.alerted]);}
    catch {new Notice(t("未能保存转换状态，请确认磁盘空间并核对加密文件夹。","Could not save the conversion state. Check disk space and review the encrypted folder."));}
  }
  pathFor(path) {
    if (!this.roots.size || typeof path!=="string" || !path) return "";
    for (const root of this.roots) if (insideFolder(path,root)) return root;
    return "";
  }
  related(path) {
    return this.pathFor(path) || [...this.roots].some(p=>insideFolder(p,path));
  }
  scan() {
    const next=new Set();
    for (const file of this.vault.getFiles()) {
      if ((file.name===JEF_HEADER || file.name===JEF_PREVIOUS) && file.parent && !file.parent.isRoot()) next.add(file.parent.path);
    }
    for (const p of this.roots) {
      if (next.has(p)) continue;
      // A missing key must not make an existing encrypted folder writable.
      if (this.vault.getAbstractFileByPath(p) instanceof TFolder) next.add(p);
      this.drop(p);
    }
    this.roots=next;
    for (const f of this.vault.getFiles()) if (f.path.endsWith(JEF_PART) && this.pathFor(f.path)) this.warn(this.pathFor(f.path));
  }
  files(path) {
    return this.vault.getFiles().filter(f=>insideFolder(f.path,path) && !jefInternal(f.path));
  }
  raw(path) {return this.vault.adapter.readBinary(path).then(b=>new Uint8Array(b));}
  async checked(file,data) {
    if (this.vault.getAbstractFileByPath(file.path)!==file || !jefEqual(await this.raw(file.path),data))
      throw Error(t("校验失败或文件已在其他地方改动：","Verification failed or the file changed elsewhere. Check ")+file.path);
  }
  run(fn) {
    const result=this.queue.then(()=>{
      if (!this.live) throw Error(t("插件已关闭，操作已取消。","Plugin disabled. Operation canceled."));
      return fn();
    });
    this.queue=result.catch(()=>{});
    return result;
  }
  async header(root) {
    const file=this.vault.getAbstractFileByPath(root+"/"+JEF_HEADER);
    if (!(file instanceof TFile)) throw Error(t("缺少 ","Missing ")+JEF_HEADER+t("，请从备份还原，或核对同目录内的 ",". Restore it from a backup or check the file in the same folder named ")+JEF_PREVIOUS+t("。","."));
    return {file,text:jefString(await this.raw(file.path))};
  }
  require(root) {
    const session=this.sessions.get(root);
    if (!session || this.busy===root) throw Error(t("请先解锁文件夹，或等待当前操作完成。","Unlock the folder first or wait for the current operation to finish."));
    return session;
  }
  // Each conversion can be resumed. Only a verified ciphertext is ever staged.
  async replace(file,expected,output,encrypted,options) {
    const path=file.path, temp=path+JEF_PART;
    if (await this.vault.adapter.exists(temp)) throw Error(t("发现未完成的转换，请重新解锁以核对：","An unfinished conversion was found. Unlock again to check ")+path);
    const part=await this.original.createBinary(temp,encrypted.slice().buffer);
    await this.checked(part,encrypted);
    if (!this.live || file.path!==path) throw Error(t("操作中断，密文副本已保留。","Operation interrupted. The encrypted copy was kept."));
    await this.checked(file,expected);
    // For text the callback checks again inside Obsidian's write transaction.
    let transactional=jefEncrypted(expected) && jefEncrypted(output);
    if (!transactional && file.extension.toLowerCase()==="md") {
      try {
        transactional=jefEqual(jefText(jefString(expected)),expected) && jefEqual(jefText(jefString(output)),output);
      } catch { /* Preserve non-UTF-8 bytes exactly. */ }
    }
    if (transactional && this.original.process) {
      await this.original.process(file,current=>{
        if (current!==jefString(expected)) throw Error(t("文件已变化，请重新打开。","File changed. Reopen it to continue."));
        return jefString(output);
      },options);
    } else {
      await this.original.modifyBinary(file,output.slice().buffer,options);
    }
    await this.checked(file,output);
    await this.removePart(part,encrypted);
  }
  async removePart(part,expected) {
    if (!part.path.endsWith(JEF_PART) || !jefEncrypted(expected)) throw Error(t("暂存文件异常，已保留。","Unexpected temporary file. It was kept for recovery."));
    await this.checked(part,expected);
    await this.original.delete(part,true);
  }
  async resume(root,session) {
    for (const part of this.vault.getFiles().filter(f=>insideFolder(f.path,root) && f.path.endsWith(JEF_PART))) {
      const path=part.path.slice(0,-JEF_PART.length);
      const pending=await this.raw(part.path);
      let plain;
      try { plain=await FolderCipher.open(session,pending); }
      catch {
        throw Error(t("无法验证暂存文件 ","Could not verify the temporary file ")+part.path+t("。请先备份整个目录，确认原件完整后将暂存文件移到库外保留，再重试。",". Back up the whole folder, verify the original, then move the temporary file outside the vault for safekeeping and try again."));
      }
      const file=this.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile)) {
        if (file || await this.vault.adapter.exists(path)) throw Error(t("恢复路径冲突：","Recovery path already in use at ")+path);
        const restored=await this.original.createBinary(path,pending.slice().buffer);
        await this.checked(restored,pending);
      } else {
        const current=await this.raw(path);
        if (!jefEqual(current,pending) && !jefEqual(current,plain)) {
          let damaged=false;
          if (jefEncrypted(current)) {
            try {await FolderCipher.open(session,current);} catch {damaged=true;}
          }
          // Preserve both versions, never guess which edit was intended.
          if (damaged) {
            const bad=await this.original.createBinary(path+".damaged-"+stamp()+".jef-bak",current.slice().buffer);
            await this.checked(bad,current);
            await this.checked(file,current);
            await this.original.modifyBinary(file,pending.slice().buffer);
            await this.checked(file,pending);
            await this.removePart(part,pending);
            new Notice(t("已从暂存密文恢复，受损版本保留在 ","Recovered from the encrypted temporary file. The damaged version was kept at ")+bad.path,10000);
            continue;
          }
          const conflict=path+".recovered-"+stamp()+"."+file.extension;
          const copy=await this.original.createBinary(conflict,pending.slice().buffer);
          await this.checked(copy,pending);
          new Notice(t("保留了不同版本的加密副本：","A different encrypted copy was kept at ")+conflict,10000);
        }
      }
      await this.removePart(part,pending);
    }
  }
  async prepareTabs(root,closing=false) {
    const leaves=[];
    this.app.workspace.iterateAllLeaves(leaf=>{
      const path=leaf.view?.file?.path || (leaf.isDeferred && leaf.getViewState()?.state?.file);
      if (typeof path==="string" && insideFolder(path,root)) leaves.push(leaf);
    });
    for (const leaf of leaves) {
      if (!leaf.isDeferred && !this.guard.locked(root)) {
        if (leaf.view instanceof PrivateSpace) await leaf.view.seal();
        else if (leaf.view.file?.extension==="md") await leaf.view.save?.();
      }
    }
    if (closing) for (const leaf of leaves) leaf.detach();
  }
  async configure(folder,mode,password,nextPassword="",alive=()=>true,progress=()=>{}) {
    const root=folder.path;
    if (this.transition || !root || folder.isRoot()) throw Error(t("请等待文件夹操作完成，或选择具体文件夹。","Wait for the current operation to finish or select a specific folder."));
    this.transition=true;
    const epoch=this.guard.epoch;
    const check=()=>{
      if (!this.live || !alive() || this.guard.epoch!==epoch ||
          folder.path!==root || this.vault.getAbstractFileByPath(root)!==folder) throw Error(t("操作已中止。已处理的文件会在下次解锁时核对。","Operation stopped. Processed files will be checked the next time you unlock the folder."));
    };
    try {
      if (!["encrypt","unlock","change","decrypt"].includes(mode)) throw Error(t("无效的文件夹操作。","Invalid folder operation."));
      if ((mode==="encrypt" || mode==="change") && (nextPassword||"").trim().length<10) throw Error(t("加密密码至少 10 位。","Use at least 10 characters for the encryption password."));
      if (mode==="encrypt") {
        if (this.related(root) || [...this.guard.rules.keys()].some(p=>insideFolder(root,p)||insideFolder(p,root)))
          throw Error(t("存在重叠保护，请先解除已有保护。","Folder protection overlaps. Remove existing protection first."));
        if (this.vault.getFiles().some(f=>insideFolder(f.path,root) && jefInternal(f.path)))
          throw Error(t("文件夹中有保留名称或旧密钥，请检查后再试。","The folder contains a reserved name or an old key. Check it and try again."));
      } else if (!this.roots.has(root)) throw Error(t("加密文件夹已变化。","The encrypted folder changed."));
      const priorPath=root+"/"+JEF_PREVIOUS;
      if (await this.vault.adapter.exists(priorPath)) throw Error(t("有未完成的改密，请先备份目录并核对 ","Password change incomplete. Back up the folder and check ")+JEF_HEADER+t(" 和 "," and ")+JEF_PREVIOUS+t("。请将旧密钥备份移出目录后重试。",". Move the previous key backup out of the folder and try again."));
      const existing=mode==="encrypt"?null:await this.header(root);
      const session=existing?await FolderCipher.unlock(existing.text,password,mode==="change"?nextPassword:null)
        :await FolderCipher.create(nextPassword);
      check();
      if (mode==="change") {
        await this.run(async ()=>{
          check();
          const backup=await this.original.create(priorPath,existing.text);
          await this.checked(backup,jefText(existing.text));
          try {
            check();
            await this.original.process(existing.file,current=>{
              if (current!==existing.text) throw Error(t("密钥已变化，请重试。","The key changed. Try again."));
              return session.header;
            });
            await this.checked(existing.file,jefText(session.header));
            await FolderCipher.unlock((await this.header(root)).text,nextPassword);
          } catch (err) {
            try {
              const latest=await this.header(root);
              if (latest.text===session.header) {
                await this.original.process(existing.file,raw=>{
                  if (raw!==session.header) throw Error();
                  return existing.text;
                });
              }
              await this.checked(existing.file,jefText(existing.text));
              await this.checked(backup,jefText(existing.text));
              await this.original.delete(backup,true);
            } catch {
              throw Error(t("改密未完成，已保留 ","Password change incomplete. The previous key was kept in ")+JEF_PREVIOUS+t(" 作为旧密钥备份。请备份整个目录后核对。",". Back up the entire folder before checking it."));
            }
            throw err;
          }
          await this.checked(backup,jefText(existing.text));
          await this.original.delete(backup,true);
          if (this.sessions.has(root)) this.sessions.set(root,session);
        });
        return;
      }
      await this.prepareTabs(root,true);
      await this.run(async ()=>{
        check();
        this.busy=root;
        this.warn(root);
        try {
          if (!existing) {
            for (const f of this.files(root)) {
              check();
              if (jefEncrypted(await this.raw(f.path))) throw Error(t("发现已有密文，请先还原原密钥文件：","Existing encrypted data found. Restore the original key file before continuing with ")+f.path);
            }
            check();
            await this.original.create(root+"/"+JEF_HEADER,session.header);
            this.roots.add(root);
          }
          if ((await this.header(root)).text!==session.header) throw Error(t("密钥文件校验失败，未继续转换。","Key file verification failed. Conversion stopped."));
          this.drop(root);
          this.guard.refresh(root);
          await this.resume(root,session);
          const files=this.files(root);
          // Authenticate all existing ciphertext before exposing or converting anything.
          for (const f of files) {
            check();
            const raw=await this.raw(f.path);
            if (jefEncrypted(raw)) await FolderCipher.open(session,raw);
          }
          let i=0;
          for (const file of files) {
            check();
            if (!insideFolder(file.path,root)) throw Error(t("文件位置已变化，请重试。","The file moved. Try again."));
            progress(++i,files.length);
            const current=await this.raw(file.path);
            const encrypted=jefEncrypted(current);
            const plain=encrypted?await FolderCipher.open(session,current):current;
            if (mode==="decrypt") {
              if (encrypted) await this.replace(file,current,plain,current);
            } else {
              if (!encrypted) {
                const output=await FolderCipher.seal(session,plain);
                check();
                await this.replace(file,current,output,output);
              }
              if (mode==="unlock") this.cache(file,plain);
            }
          }
          check();
          const list=this.files(root),processed=new Set(files);
          if (list.length!==files.length || list.some(f=>!processed.has(f))) throw Error(t("文件列表已变化，请再次解锁核对。","The file list changed. Unlock again to review it."));
          if (mode==="decrypt") {
            const {file,text}=await this.header(root);
            if (text!==session.header) throw Error(t("密钥文件已变化，已停止。","The key file changed. Operation stopped."));
            for (const f of list) if (jefEncrypted(await this.raw(f.path))) throw Error(t("仍有密文，已保留密钥。","Encrypted files remain. The key was kept."));
            check();
            await this.original.delete(file,true);
            this.roots.delete(root);
          } else {
            if (mode==="unlock") this.sessions.set(root,session);
          }
          this.warn(root,false);
          this.guard.touched=Date.now();
        } finally {
          this.busy="";
          if (this.alerted.has(root) && this.roots.has(root))
            new Notice(t("转换未完成，目录可能含明文。请保留所有文件，重新解锁核对或重试解除加密。","Conversion incomplete. The folder may contain unencrypted files. Keep all files and unlock again to check them, or retry decryption."),12000);
          if (!this.sessions.has(root)) this.drop(root);
          if (this.live) this.repaint(root);
        }
      });
    } finally {this.transition=false;}
  }
  drop(root) {
    this.sessions.delete(root);
    for (const [file,entry] of this.resources) if (entry.root===root) {
      URL.revokeObjectURL(entry.url);
      this.resources.delete(file);
    }
  }
  cache(file,bytes) {
    const mime={png:"image/png",jpg:"image/jpeg",jpeg:"image/jpeg",gif:"image/gif",webp:"image/webp",
      avif:"image/avif",pdf:"application/pdf",mp3:"audio/mpeg",ogg:"audio/ogg",m4a:"audio/mp4",wav:"audio/wav",
      mp4:"video/mp4",webm:"video/webm"}[file.extension.toLowerCase()];
    if (!mime || typeof mime!=="string") return;
    if (this.resources.has(file)) URL.revokeObjectURL(this.resources.get(file).url);
    this.resources.set(file,{root:this.pathFor(file.path),url:URL.createObjectURL(new Blob([bytes],{type:mime}))});
  }
  repaint(root) {
    this.guard.refresh(root);
  }
  async lock(root="") {
    const roots=[...this.sessions.keys()].filter(p=>!root || insideFolder(p,root));
    for (const p of roots) {
      try {await this.prepareTabs(p,true);}
      catch {
        new Notice(t("笔记保存失败，文件夹仍处于解锁状态。请先保存编辑再锁定：","A note could not be saved. The folder is still unlocked. Save your edits before locking ")+p,0);
        continue;
      }
      await this.run(()=>{
        this.drop(p);
        this.repaint(p);
      });
    }
  }
  async plaintext(file,binary) {
    const root=this.pathFor(file.path), session=this.sessions.get(root);
    if (!session || this.busy===root) throw Error(t("文件夹已锁定或正在转换，请先解锁。","The folder is locked or being converted. Unlock it first."));
    const bytes=await FolderCipher.open(session,await this.raw(file.path));
    if (this.sessions.get(root)!==session) throw Error(t("文件夹已重新锁定。","The folder was locked again."));
    return binary?bytes.buffer:jefString(bytes);
  }
  async write(method,file,value,options) {
    const creating=method.startsWith("create"),path=creating?file:file.path,root=this.pathFor(path);
    const session=this.require(root);
    const binary=method.endsWith("Binary");
    if (jefInternal(path)) throw Error(t("请勿修改加密文件夹的密钥或恢复文件。","Do not modify encrypted folder keys or recovery files."));
    return this.run(async ()=>{
      if (this.require(root)!==session || (!creating && path!==file.path)) throw Error(t("文件夹状态已变化。","The folder state changed."));
      const current=creating?null:await this.raw(path);
      const before=creating?null:await FolderCipher.open(session,current);
      if (method==="process") value=value(jefString(before));
      if (!binary && typeof value!=="string") throw Error(t("笔记写入内容无效。","Invalid note content."));
      let bytes=binary?new Uint8Array(value):jefText(value);
      if (method.startsWith("append")) {
        const joined=new Uint8Array(before.length+bytes.length);
        joined.set(before);joined.set(bytes,before.length);bytes=joined;
      }
      if (jefEncrypted(bytes)) throw Error(t("不能把密文再次保存为正文。","Encrypted data cannot be saved as note text."));
      if (before && jefEqual(before,bytes)) return method==="process"?value:undefined;
      const output=await FolderCipher.seal(session,bytes);
      if (this.require(root)!==session || !this.live || (!creating && file.path!==path)) throw Error(t("文件夹已锁定或文件已移动。","The folder was locked or the file moved."));
      if (creating) {
        file=await this.original.createBinary(path,output.slice().buffer,options);
        await this.checked(file,output);
      } else await this.replace(file,current,output,output,options);
      if (this.sessions.get(root)===session) this.cache(file,bytes);
      if (creating) return file;
      if (method==="process") return value;
    });
  }
  async transfer(method,file,dest,options) {
    const source=file.path,from=this.pathFor(source),to=this.pathFor(dest);
    if (jefInternal(source) || jefInternal(dest)) throw Error(t("密钥或恢复文件不能单独移动。","Key and recovery files cannot be moved separately."));
    if (from) this.require(from);
    if (to) this.require(to);
    if (from && from!==to) throw Error(t("请先永久解除文件夹加密，再移出文件。","Remove folder encryption permanently before moving files out."));
    if (file instanceof TFolder) {
      if (from!==to || this.related(source) && !from) throw Error(t("请在原位置解密后再移动整个受保护目录。","Decrypt the folder in place before moving the entire protected folder."));
      return this.original[method](file,dest,options);
    }
    if (method==="copy") {
      const bytes=from?await this.plaintext(file,true):await this.vault.adapter.readBinary(source);
      return this.write("createBinary",dest,bytes,options);
    }
    if (from===to) return this.original.rename(file,dest);
    const session=this.require(to);
    return this.run(async ()=>{
      if (file.path!==source || this.require(to)!==session) throw Error(t("文件位置已变化。","The file moved."));
      const current=await this.raw(source);
      if (jefEncrypted(current)) throw Error(t("不能移入其他文件夹的密文。","Cannot move encrypted data from another folder here."));
      const encrypted=await FolderCipher.seal(session,current);
      await this.checked(file,current);
      await this.original.rename(file,dest);
      try {
        await this.replace(file,current,encrypted,encrypted);
        this.cache(file,current);
      } catch (e) {
        if (jefEqual(await this.raw(dest),current) && !(await this.vault.adapter.exists(source))) {
          await this.original.rename(file,source);
        }
        throw e;
      }
    });
  }
  wrap(method,fn) {
    const vault=this.vault, original=vault[method];
    if (typeof original!=="function") return;
    const own=Object.hasOwn(vault,method);
    const base=this.original[method]=original.bind(vault);
    const installed=(...args)=>this.live && this.roots.size ? fn(...args):base(...args);
    vault[method]=installed;
    this.restores.push(()=>{
      if (vault[method]!==installed) return;
      if (own) vault[method]=original;
      else delete vault[method];
    });
  }
  install() {
    const {vault,guard}=this;
    this.scan();
    // Leave the low-level adapter untouched. Only wrap this vault, never its prototype.
    for (const method of ["read","cachedRead","readBinary"]) this.wrap(method,(file,...rest)=>
      this.pathFor(file.path) && !jefInternal(file.path)?this.plaintext(file,method==="readBinary"):this.original[method](file,...rest));
    for (const m of ["modify","modifyBinary","append","appendBinary","process","create","createBinary"]) {
      this.wrap(m,(file,...rest)=>{
        const path=typeof file==="string"?file:file.path;
        return this.pathFor(path)?this.write(m,file,...rest):this.original[m](file,...rest);
      });
    }
    for (const m of ["rename","copy"]) this.wrap(m,(file,dest,options)=>{
      const p=this.pathFor(file.path);
      if (file instanceof TFolder && p===file.path && m==="rename" && !this.related(dest) && !this.transition)
        return this.original.rename(file,dest);
      if (this.related(file.path) || this.pathFor(dest)) return this.transfer(m,file,dest,options);
      return this.original[m](file,dest,options);
    });
    for (const m of ["delete","trash"]) this.wrap(m,(file,...rest)=>{
      const root=this.pathFor(file.path);
      if ((root && (!this.sessions.has(root) || jefInternal(file.path))) ||
        (file instanceof TFolder && [...this.roots].some(r=>insideFolder(r,file.path))))
        return Promise.reject(Error(t("请先解除文件夹加密，不能直接删除密钥或整个加密目录。","Remove encryption before deleting a key or an entire encrypted folder.")));
      return this.original[m](file,...rest);
    });
    this.wrap("getResourcePath",(file,...rest)=>{
      const root=this.pathFor(file.path);
      if (!root) return this.original.getResourcePath(file,...rest);
      return this.sessions.has(root)?this.resources.get(file)?.url || "about:blank":"about:blank";
    });
    for (const type of ["create","rename","delete","modify"]) {
      guard.registerEvent(vault.on(type,(file,old)=>this.changed(type,file,old)));
    }
    this.app.workspace.onLayoutReady(()=>{
      if (!this.live) return;
      this.scan();
      guard.sync();
      if ([...this.roots].some(root=>this.alerted.has(root)))
        new Notice(t("部分加密文件夹需要核对，可能含有明文。请解锁带提醒的文件夹。","Some encrypted folders may contain unencrypted files. Unlock the flagged folders to review them."),10000);
    });
  }
  changed(type,file,old) {
    if (!this.live) return;
    if (file instanceof TFolder) {
      if (type==="rename" || type==="delete") {
        let moved=false;
        for (const root of [...this.roots]) if (insideFolder(root,old || file.path)) {
          const session=this.sessions.get(root);
          if (this.alerted.has(root)) {
            this.warn(root,false);
            if (type==="rename") this.warn(file.path+root.slice(old.length));
          }
          this.drop(root);
          this.roots.delete(root);
          if (type==="rename") {
            const next=file.path+root.slice(old.length);
            this.roots.add(next);
            if (session) this.sessions.set(next,session);
          }
          moved=true;
        }
        if (moved) this.guard.refresh();
      }
      return;
    }
    if (file.name===JEF_HEADER || old?.endsWith?.("/"+JEF_HEADER)) {
      if (type==="rename" && old?.endsWith?.("/"+JEF_HEADER) && this.roots.has(file.parent?.path)) return;
      if (!this.busy && !this.transition) {
        this.scan();
        const p=this.pathFor(old || file.path);
        if (p) {this.drop(p);this.guard.refresh(p);}
      }
      return;
    }
    if (type==="delete" || jefInternal(file.path)) return;
    const root=this.pathFor(file.path);
    if (!root || this.busy===root) return;
    // External or synchronised writes bypass Vault. Never auto-convert a
    // directory merely because someone synced a marker into it.
    this.run(async ()=>{
      if (this.vault.getAbstractFileByPath(file.path)!==file || this.pathFor(file.path)!==root || jefInternal(file.path)) return;
      const raw=await this.raw(file.path);
      const session=this.sessions.get(root);
      if (jefEncrypted(raw)) return;
      if (!session) {
        if (!this.alerted.has(root)) {
          this.warn(root);
          this.guard.sync();
          new Notice(t("加密目录中发现外部写入的明文，请解锁核对并加密：","An external app wrote unencrypted files. Unlock to check and encrypt the folder at ")+root,12000);
        }
        return;
      }
      const encrypted=await FolderCipher.seal(session,raw);
      if (this.sessions.get(root)!==session || this.pathFor(file.path)!==root) return;
      await this.replace(file,raw,encrypted,encrypted);
      this.cache(file,raw);
    }).catch(e=>{this.warn(root);this.guard.sync();report(e);});
  }
  unload() {
    // Do not leave decrypted native tabs editable after the write hooks disappear.
    if (this.sessions.size) {
      const leaves=[];
      this.app.workspace.iterateAllLeaves(l=>{
        if (this.sessions.has(this.pathFor(l.view?.file?.path))) leaves.push(l);
      });
      for (const l of leaves) l.detach();
    }
    this.live=false;
    for (const root of this.sessions.keys()) this.drop(root);
    for (const restore of this.restores.reverse()) restore();
    this.restores.length=0;
  }
}

module.exports = Journal;

/* nosourcemap */
