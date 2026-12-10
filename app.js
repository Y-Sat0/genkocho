// 原稿帳: GitHub の非公開リポジトリにある原稿を、スマホ・タブレットで読んで直す。
// 設計: ../../docs/specs/2026-12-10_外出先の読み書き_設計.md
// 本文は textContent だけで出す。ファイルの中身は { bom, eol, text(LF) } に分けて持ち、送るときに元の形へ戻す。
"use strict";

const WORKS = "02_self/Novel/works";
const $ = (id) => document.getElementById(id);
const local = ["127.0.0.1", "localhost"].includes(location.hostname);
// 試験用の代役 API は、この端末（localhost）で開いたときだけ使える
const API = (local && new URLSearchParams(location.search).get("api") === "/api") ? "/api" : "https://api.github.com";

let settings = JSON.parse(localStorage.getItem("settings") || "null");
let prefs = Object.assign({ vertical: false, size: 18, theme: 0 }, JSON.parse(localStorage.getItem("prefs") || "{}"));
let stack = [];       // 画面の戻り先
let doc = null;       // 開いている話 { path, label, base, sha, text, pending }
let editing = null;   // 直している行番号（null は全文）

// ---- 端末の保存（IndexedDB）----
const dbReady = new Promise((resolve, reject) => {
  const open = indexedDB.open("genkou", 1);
  open.onupgradeneeded = () => { open.result.createObjectStore("cache"); open.result.createObjectStore("pending"); };
  open.onsuccess = () => resolve(open.result);
  open.onerror = () => reject(open.error);
});
async function idb(store, mode, run) {
  const db = await dbReady;
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = run(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
  });
}
const get = (store, key) => idb(store, "readonly", (s) => s.get(key));
const put = (store, key, value) => idb(store, "readwrite", (s) => s.put(value, key));
const del = (store, key) => idb(store, "readwrite", (s) => s.delete(key));
const keys = (store) => idb(store, "readonly", (s) => s.getAllKeys());

// ---- GitHub ----
class ApiError extends Error {
  constructor(status) { super("API " + status); this.status = status; }
}
async function api(path, options = {}) {
  const url = `${API}/repos/${settings.repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}`
    + (options.method ? "" : `?ref=${encodeURIComponent(settings.branch)}`);
  const res = await fetch(url, Object.assign({ cache: "no-store" }, options, {
    headers: { Authorization: "Bearer " + settings.token, Accept: "application/vnd.github+json" },
  }));
  if (!res.ok) throw new ApiError(res.status);
  return res.json();
}

function decode(b64) {
  const bytes = Uint8Array.from(atob(b64.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  let raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  const bom = raw.startsWith("﻿");
  if (bom) raw = raw.slice(1);
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  return { bom, eol, text: raw.replace(/\r\n/g, "\n") };
}
function encode(file, text) {
  const bytes = new TextEncoder().encode((file.bom ? "﻿" : "") + text.replace(/\n/g, file.eol));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// 通信できればそれを控えに残し、できなければ控えを出す
async function load(path) {
  const key = settings.repo + "@" + settings.branch + ":" + path;
  try {
    const data = await api(path);
    const value = Array.isArray(data)
      ? data.map((e) => ({ name: e.name, path: e.path, type: e.type }))
      : Object.assign(decode(data.content), { sha: data.sha });
    await put("cache", key, value);
    return { value, offline: false };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const value = await get("cache", key);
    if (value === undefined) throw error;
    return { value, offline: true };
  }
}

// ---- 画面 ----
function status(message) { $("status").textContent = message; }
function explain(error) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "トークンが違うか期限切れです。設定で入れ直してください。";
    if (error.status === 403) return "GitHub に拒否されました（権限か回数の上限）。";
    if (error.status === 404) return "見つかりません。リポジトリ名・ブランチ・トークンの対象を確かめてください。";
    return `GitHub のエラーです（${error.status}）。`;
  }
  return "通信できません。端末の控えもありません。";
}
function show(section, title) {
  for (const id of ["settings", "listing", "reader"]) $(id).hidden = id !== section;
  $("title").textContent = title;
  $("back").hidden = stack.length < 2;
  $("save-all").hidden = true;
}
async function go(view) { stack.push(view); await render(); }
async function render() {
  status("");
  try { await stack[stack.length - 1](); } catch (error) { status(explain(error)); }
}
function button(label, className, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = label;
  b.className = className;
  b.onclick = onClick;
  return b;
}
function fill(items, offline) {
  $("list").replaceChildren(...items);
  if (offline) status("圏外のため、端末の控えを出しています。");
}

async function viewHome() {
  show("listing", "作品");
  $("list").replaceChildren();
  const unsent = (await keys("pending")).map((path) =>
    button(`未送信: ${path.slice(WORKS.length + 1)}`, "unsent", () => go(() => viewEpisode(path, path.split("/").pop()))));
  const last = JSON.parse(localStorage.getItem("last") || "null");
  if (last) unsent.unshift(button("続きから読む", "resume", () => go(() => viewEpisode(last.path, last.label))));
  fill(unsent, false);
  const { value, offline } = await load(WORKS);
  const works = value.filter((e) => e.type === "dir" && /^\d{4}_/.test(e.name))
    .map((e) => button(e.name, "work", () => go(() => viewWork(e.path, e.name))));
  fill(unsent.concat(works), offline);
}

const order = (name) => (name.startsWith("プロローグ") ? "" : name);
async function listOrEmpty(path) {
  try { return await load(path); } catch (error) {
    if (error.status === 404) return { value: [], offline: false };
    throw error;
  }
}
const manuscripts = (entries) => entries
  .filter((e) => e.type === "file" && e.name.endsWith(".md") && !e.name.startsWith("_"))
  .sort((a, b) => order(a.name).localeCompare(order(b.name), "ja"));
const episodeButton = (e, label) => button(label, "episode", () => go(() => viewEpisode(e.path, label)));

async function viewWork(path, name) {
  show("listing", name);
  $("list").replaceChildren();
  const texts = await listOrEmpty(path + "/20_原稿");
  const scenes = await listOrEmpty(path + "/90_作業/場面");
  const drafts = scenes.value.filter((e) => e.type === "dir").reverse()
    .map((e) => button("下書き " + e.name, "draft", () => go(() => viewScene(e.path, e.name))));
  const episodes = manuscripts(texts.value);
  fill(episodes.map((e) => episodeButton(e, e.name.replace(/\.md$/, ""))).concat(drafts), texts.offline);
  $("save-all").hidden = false;
  $("save-all").onclick = async () => {
    try {
      let count = 0;
      for (const e of episodes) {
        const result = await load(e.path);
        if (result.offline) return status("圏外なので保存できません。");
        status(`保存中… ${++count}/${episodes.length}`);
      }
      status(`${count} 話を端末に保存しました。`);
    } catch (error) { status(explain(error)); }
  };
}

async function viewScene(path, name) {
  show("listing", "下書き " + name);
  $("list").replaceChildren();
  const { value, offline } = await load(path);
  const items = value.filter((e) => e.type === "file" && e.name === "仕様書.md").map((e) => episodeButton(e, "仕様書"));
  for (const dir of value.filter((e) => e.type === "dir" && /^稿\d+$/.test(e.name))) {
    for (const e of manuscripts((await load(dir.path)).value)) items.push(episodeButton(e, dir.name));
  }
  fill(items, offline);
  if (!items.length) status("下書きはまだありません。");
}

async function viewEpisode(path, label) {
  show("reader", label);
  $("body").replaceChildren();
  doc = null;
  const pending = await get("pending", path);
  let result = null;
  try { result = await load(path); } catch (error) { if (!pending) throw error; }
  const file = pending ? pending.base : result.value;
  doc = { path, label, base: file, text: pending ? pending.text : file.text, pending: !!pending };
  draw();
  restorePosition();
  localStorage.setItem("last", JSON.stringify({ path, label }));
  await setNeighbours(path);
  if (pending && result && result.value.sha !== file.sha) {
    status("送っていない直しがありますが、この話はPC側で先に変わっています。コピーしてから捨てるか、PCで合わせてください。");
  } else if (pending) {
    status("送っていない直しがあります。");
  } else if (result.offline) {
    status("圏外のため、端末の控えを出しています。");
  }
}

// 確定した話では、前後の話へ移れる（戻る先は一覧のまま）
async function setNeighbours(path) {
  const dir = path.slice(0, path.lastIndexOf("/"));
  $("nav").hidden = !dir.endsWith("/20_原稿");
  $("prev").disabled = $("next").disabled = true;
  if ($("nav").hidden) return;
  let list;
  try { list = manuscripts((await load(dir)).value); } catch { return; }
  const at = list.findIndex((e) => e.path === path);
  for (const [id, e] of [["prev", list[at - 1]], ["next", list[at + 1]]]) {
    if (at < 0 || !e) continue;
    $(id).disabled = false;
    $(id).onclick = () => {
      savePosition();
      stack[stack.length - 1] = () => viewEpisode(e.path, e.name.replace(/\.md$/, ""));
      render();
    };
  }
}

// 読んでいた場所は、画面の先頭にある段落の番号で覚える（文字の大きさや縦横を変えてもずれない）
function savePosition() {
  if (!doc || $("reader").hidden) return;
  const box = $("body").getBoundingClientRect();
  const index = [...$("body").children].findIndex((p) => {
    const r = p.getBoundingClientRect();
    return prefs.vertical ? r.left < box.right - 4 : r.bottom > box.top + 4;
  });
  if (index >= 0) localStorage.setItem("pos:" + doc.path, String(index));
}
function restorePosition() {
  const p = $("body").children[Number(localStorage.getItem("pos:" + doc.path) || 0)];
  $("body").scrollTo(0, 0);
  if (p && p !== $("body").firstChild) p.scrollIntoView({ block: "start" });
}
let positionTimer = 0;

function ruby(p, line) {
  let last = 0;
  for (const m of line.matchAll(/[｜|]([^｜|《》]+)《([^《》]+)》/g)) {
    const r = document.createElement("ruby");
    const rt = document.createElement("rt");
    rt.textContent = m[2];
    r.append(m[1], rt);
    p.append(line.slice(last, m.index), r);
    last = m.index + m[0].length;
  }
  p.append(line.slice(last) || (line ? "" : "　"));
}
function draw() {
  const lines = doc.text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const { scrollLeft, scrollTop } = $("body");
  $("body").replaceChildren(...lines.map((line, i) => {
    const p = document.createElement("p");
    ruby(p, line);
    p.onclick = () => { if ($("edit-mode").getAttribute("aria-pressed") === "true") openEditor(i, line); };
    return p;
  }));
  $("body").scrollTo(scrollLeft, scrollTop);   // 直したあとも同じ場所を表示する
  for (const id of ["send", "copy", "discard"]) $(id).hidden = !doc.pending;
}

function openEditor(index, text) {
  editing = index;
  $("editor-text").value = text;
  $("editor").showModal();
}
async function saveEdit() {
  let text = $("editor-text").value.replace(/\r\n/g, "\n");
  if (editing !== null) {
    const lines = doc.text.split("\n");
    lines[editing] = text;
    text = lines.join("\n");
  } else if (doc.base.text.endsWith("\n") && !text.endsWith("\n")) {
    text += "\n";
  }
  if (text === doc.text) return $("editor").close();
  doc.text = text;
  doc.pending = text !== doc.base.text;
  if (doc.pending) await put("pending", doc.path, { base: doc.base, text });
  else await del("pending", doc.path);
  $("editor").close();   // 保存が終わってから閉じる（直後に閉じられても残るように）
  draw();
  status(doc.pending ? "端末に保存しました（まだ送っていません）。" : "元の本文に戻りました。");
}

async function send() {
  $("send").disabled = true;
  try {
    const name = doc.path.slice(WORKS.length + 1);
    const saved = await api(doc.path, {
      method: "PUT",
      body: JSON.stringify({
        message: `Edit ${name} from mobile`,
        content: encode(doc.base, doc.text),
        sha: doc.base.sha,
        branch: settings.branch,
      }),
    });
    doc.base = Object.assign({}, doc.base, { text: doc.text, sha: saved.content.sha });
    doc.pending = false;
    await del("pending", doc.path);
    await put("cache", settings.repo + "@" + settings.branch + ":" + doc.path, doc.base);
    draw();
    status("送りました。PCで git pull してから /novel-revise で取り込みます。");
  } catch (error) {
    if (error.status === 409 || error.status === 422) {
      status("この話はPC側で先に変わっていたので、上書きしませんでした。直しは端末に残っています。");
    } else {
      status((error instanceof ApiError ? explain(error) : "通信できません。") + " 直しは端末に残っています。");
    }
  } finally {
    $("send").disabled = false;
  }
}

function applyPrefs() {
  document.documentElement.dataset.theme = String(prefs.theme);
  $("body").style.fontSize = prefs.size + "px";
  $("body").classList.toggle("vertical", prefs.vertical);
  $("vertical").setAttribute("aria-pressed", String(prefs.vertical));
  localStorage.setItem("prefs", JSON.stringify(prefs));
}
function viewSettings() {
  show("settings", "設定");
  $("repo").value = settings ? settings.repo : "";
  $("branch").value = settings ? settings.branch : "main";
  $("token").value = "";
}

$("back").onclick = () => { savePosition(); stack.pop(); render(); };
$("body").addEventListener("scroll", () => {
  clearTimeout(positionTimer);
  positionTimer = setTimeout(savePosition, 200);
});
addEventListener("pagehide", savePosition);
$("open-settings").onclick = () => go(viewSettings);
$("save-settings").onclick = () => {
  const repo = $("repo").value.trim();
  const token = $("token").value.trim() || (settings && settings.token);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token) return status("リポジトリ（持ち主/名前）とトークンを入れてください。");
  settings = { repo, token, branch: $("branch").value.trim() || "main" };
  localStorage.setItem("settings", JSON.stringify(settings));
  $("token").value = "";
  stack = [];
  go(viewHome);
};
$("clear-settings").onclick = async () => {
  if (!confirm("送っていない直しも消えます。消しますか？")) return;
  localStorage.clear();
  await idb("cache", "readwrite", (s) => s.clear());
  await idb("pending", "readwrite", (s) => s.clear());
  location.reload();
};
$("vertical").onclick = () => { prefs.vertical = !prefs.vertical; applyPrefs(); };
$("smaller").onclick = () => { prefs.size = Math.max(14, prefs.size - 2); applyPrefs(); };
$("larger").onclick = () => { prefs.size = Math.min(30, prefs.size + 2); applyPrefs(); };
$("theme").onclick = () => { prefs.theme = (prefs.theme + 1) % 3; applyPrefs(); };
$("edit-mode").onclick = () => {
  const on = $("edit-mode").getAttribute("aria-pressed") !== "true";
  $("edit-mode").setAttribute("aria-pressed", String(on));
  status(on ? "直したい段落をタップしてください。" : "");
};
$("edit-all").onclick = () => { if (doc) openEditor(null, doc.text); };
$("editor-ok").onclick = saveEdit;
$("editor-cancel").onclick = () => $("editor").close();
$("send").onclick = send;
$("copy").onclick = async () => {
  await navigator.clipboard.writeText(doc.text);
  status("全文をコピーしました。");
};
$("discard").onclick = async () => {
  if (!confirm("この話の直しを捨てて、GitHub の本文を読み直しますか？")) return;
  await del("pending", doc.path);
  render();
};

applyPrefs();
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
go(settings ? viewHome : viewSettings);
