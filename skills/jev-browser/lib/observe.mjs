// Page perception shared by every backend.
// ENUMERATOR_SOURCE runs inside the page and returns a compact, JSON-serializable
// observation. It tags interactive elements with data-jev-id so a later action can
// address them with the CSS selector [data-jev-id="N"].
import { sha256, truncate } from "./util.mjs";

export const ENUMERATOR_SOURCE = String.raw`
(function jevEnumerate(opts) {
  opts = opts || {};
  var maxCandidates = opts.maxCandidates || 100;
  var maxTextChars = opts.maxTextChars || 3000;
  var maxHeadings = opts.maxHeadings || 12;
  var maxNameChars = opts.maxNameChars || 80;
  var keywords = Array.isArray(opts.keywords) ? opts.keywords.map(function (k) { return String(k).toLowerCase(); }).filter(Boolean) : [];
  var doc = document;
  var win = window;
  var vw = win.innerWidth || doc.documentElement.clientWidth;
  var vh = win.innerHeight || doc.documentElement.clientHeight;
  var rich = !!opts.rich;
  var offset = opts.offset || 0;
  if (rich && (vw < 2 || vh < 2 || !doc.body)) return null;

  function clean(text) {
    return (text || "").replace(/[\uE000-\uF8FF]/g, "").replace(/\s+/g, " ").trim();
  }
  function clip(text, n) {
    text = clean(text);
    return text.length > n ? text.slice(0, n - 1) + "…" : text;
  }
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    var style = win.getComputedStyle(el);
    if (!style || style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
    if (parseFloat(style.opacity || "1") === 0) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    if (rect.bottom < -vh * 2 || rect.top > vh * 4) return false; // far outside; still counted as scrollable content
    return true;
  }
  // ARIA 1.2 comboboxes are text inputs: role="combobox" may sit on the input itself
  // (DuckDuckGo) or on a wrapper element (Wikipedia). Either way the field stays typeable.
  function isComboboxField(el, role) {
    var tag = el.tagName.toLowerCase();
    if (tag !== "input" && tag !== "textarea" && !el.isContentEditable) return false;
    if (role === "combobox") return true;
    var wrapper = el.closest("[role=combobox]");
    return !!wrapper && wrapper !== el;
  }
  function roleOf(el) {
    var tag = el.tagName.toLowerCase();
    var role = el.getAttribute("role");
    if (role) {
      var named = role.toLowerCase();
      if (isComboboxField(el, named)) return "textbox";
      var typeable = tag === "textarea" || el.isContentEditable || (tag === "input" && !/^(button|submit|reset|image|checkbox|radio|file|hidden|range|color)$/.test((el.getAttribute("type") || "text").toLowerCase()));
      if (typeable && /^(searchbox|spinbutton|gridcell|cell)$/.test(named)) return "textbox";
      if (tag === "input" && (el.getAttribute("type") || "").toLowerCase() === "file") return "file";
      return named;
    }
    if (tag === "a") return el.hasAttribute("href") ? "link" : "text";
    if (tag === "button") return "button";
    if (tag === "select") return "select";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      var type = (el.getAttribute("type") || "text").toLowerCase();
      if (type === "submit" || type === "button" || type === "reset" || type === "image") return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "file") return "file";
      if (type === "hidden") return "hidden";
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    if (tag === "summary") return "button";
    if (tag === "option") return "option";
    return "clickable";
  }
  function labelText(el) {
    if (el.id) {
      var lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) return clean(lbl.innerText || lbl.textContent);
    }
    var parentLabel = el.closest("label");
    if (parentLabel) return clean(parentLabel.innerText || parentLabel.textContent).replace(clean(el.value || ""), "").trim();
    return "";
  }
  function nameOf(el, role) {
    var candidates = [
      el.getAttribute("aria-label"),
      (function () {
        var ids = el.getAttribute("aria-labelledby");
        if (!ids) return "";
        return ids.split(/\s+/).map(function (id) { var n = doc.getElementById(id); return n ? (n.innerText || n.textContent) : ""; }).join(" ");
      })(),
      role === "textbox" || role === "select" || role === "checkbox" || role === "radio" || role === "file" ? labelText(el) : "",
      el.tagName.toLowerCase() === "input" && (role === "button") ? el.value : "",
      el.innerText,
      el.textContent,
      el.getAttribute("title"),
      el.getAttribute("placeholder"),
      el.getAttribute("alt"),
      (function () { var img = el.querySelector && el.querySelector("img[alt]"); return img ? img.getAttribute("alt") : ""; })(),
      el.getAttribute("name"),
      el.getAttribute("href"),
    ];
    for (var i = 0; i < candidates.length; i++) {
      var c = clean(candidates[i]);
      if (c) return clip(c, maxNameChars);
    }
    return "";
  }
  var selector = [
    "a[href]", "button", "input", "select", "textarea", "summary", "[role=button]", "[role=link]", "[role=menuitem]",
    "[role=tab]", "[role=option]", "[role=checkbox]", "[role=radio]", "[role=switch]", "[role=combobox]", "[role=textbox]",
    "[contenteditable=true]", "[contenteditable='']", "[onclick]", "[tabindex]:not([tabindex='-1'])", "label[for]"
  ].concat(rich ? [
    "[role=gridcell]", "[role=menuitemcheckbox]", "[role=menuitemradio]", "[role=treeitem]", "[role=slider]", "[role=spinbutton]", "[role=searchbox]",
    "[aria-haspopup]", "[draggable=true]", "[ondrop]", "[dropzone]", "[aria-dropeffect]", "[class*='dropzone' i]", "[class*='drop-zone' i]", "[class*='droppable' i]",
    "[aria-roledescription*='drag' i]", "[aria-roledescription*='sortable' i]"
  ] : []).join(",");
  var DROP_ZONE = "[ondrop],[dropzone],[aria-dropeffect],[class*='dropzone' i],[class*='drop-zone' i],[class*='droppable' i]";

  function composedContains(outer, inner) {
    for (var n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
    return false;
  }
  function isCovered(el, rect) {
    var root = el.getRootNode();
    if (!root.elementFromPoint) return false;
    var points = [[0.5, 0.5], [0.15, 0.5], [0.85, 0.5], [0.5, 0.2], [0.5, 0.8]];
    var tested = 0;
    for (var i = 0; i < points.length; i++) {
      var x = rect.left + rect.width * points[i][0];
      var y = rect.top + rect.height * points[i][1];
      if (x < 0 || y < 0 || x >= vw || y >= vh) continue;
      var hit = root.elementFromPoint(x, y);
      if (!hit || hit.hasAttribute("data-jev-overlay")) continue;
      tested++;
      if (composedContains(el, hit) || composedContains(hit, el)) return false;
      var label = el.closest("label");
      if (label && label.contains(hit)) return false;
    }
    return tested > 0;
  }
  function topModal() {
    var list = doc.querySelectorAll("dialog:modal, [aria-modal=true]");
    for (var i = list.length - 1; i >= 0; i--) if (isVisible(list[i]) && !list[i].closest("[aria-hidden=true]")) return list[i];
    return null;
  }
  function cellText(c) {
    var field = c.querySelector("input:not([type=password]):not([type=checkbox]):not([type=radio]),textarea");
    var option = c.querySelector("select");
    if (option) return clean(option.selectedIndex >= 0 ? option.options[option.selectedIndex].text : "");
    return clean(field ? field.value : c.innerText);
  }
  function rowText(row) {
    var list = row.querySelectorAll("td,th,[role=gridcell],[role=rowheader],[role=cell]");
    return clip(Array.prototype.map.call(list, cellText).filter(Boolean).slice(0, 3).join(" / "), 60) || "blank row";
  }
  var EDITOR = "input:not([type=checkbox]):not([type=radio]):not([type=hidden]),textarea";
  var grids = new Map();
  function gridInfo(grid) {
    if (grids.has(grid)) return grids.get(grid);
    var all = Array.prototype.slice.call(grid.querySelectorAll("[role=row]"));
    if (!all.length) all = Array.prototype.slice.call(grid.querySelectorAll("tr"));
    var heads = all.filter(function (r) { return r.querySelector("th[role=columnheader],[role=columnheader],thead th,th[scope=col]"); });
    var info = { head: heads[heads.length - 1], heads: heads, rows: all.filter(function (r) { return heads.indexOf(r) === -1; }), editable: new Set(), labels: new Map() };
    info.rows.forEach(function (r) {
      Array.prototype.forEach.call(r.querySelectorAll(EDITOR), function (field) {
        var cell = field.closest("td,[role=gridcell]");
        if (cell && !field.disabled && !field.readOnly) info.editable.add(Array.prototype.indexOf.call(cell.parentElement.children, cell));
      });
      info.labels.set(r, rowText(r));
    });
    info.firstBlank = info.rows.filter(function (r) { return info.labels.get(r) === "blank row"; })[0];
    grids.set(grid, info);
    return info;
  }
  function gridContext(el) {
    var cell = el.closest("td,th,[role=gridcell],[role=rowheader],[role=cell],[role=columnheader]");
    var row = cell && cell.closest("tr,[role=row]");
    var grid = row && row.closest("table,[role=grid],[role=treegrid]");
    if (!grid) return null;
    var info = gridInfo(grid);
    var index = Array.prototype.indexOf.call(cell.parentElement.children, cell);
    var head = info.head && info.head !== row ? info.head.children[index] : null;
    return {
      column: head ? clip(head.getAttribute("abbr") || head.getAttribute("aria-label") || head.innerText, 40) : "",
      row: info.rows.indexOf(row) + 1,
      rowLabel: info.labels.get(row) || rowText(row),
      cell: cell,
      index: index,
      rowElement: row,
      grid: grid,
      info: info,
    };
  }
  var overflowing = new Map();
  function overflowOf(node) {
    if (!overflowing.has(node)) {
      var style = win.getComputedStyle(node);
      var x = style.overflowX;
      var y = style.overflowY;
      overflowing.set(node, x === "visible" && y === "visible" ? null : { x: x, y: y, box: node.getBoundingClientRect() });
    }
    return overflowing.get(node);
  }
  /** "scroll" when scrolling a pane shows the element, "column" when its grid column is out of view. */
  function outOfSight(el, rect, grid) {
    if (grid && rect.width < 2) return "column";
    var x = rect.left + rect.width / 2;
    var y = rect.top + rect.height / 2;
    for (var n = el.parentElement; n && n !== doc.body && n !== doc.documentElement; n = n.parentElement) {
      var pane = overflowOf(n);
      if (!pane || pane.box.width < 2 || pane.box.height < 2) continue;
      var besideX = x < pane.box.left || x > pane.box.right;
      var besideY = y < pane.box.top || y > pane.box.bottom;
      if (!besideX && !besideY) continue;
      if (besideX && grid && grid.grid !== n && !grid.grid.contains(n)) return "column";
      return (!besideX || /auto|scroll/.test(pane.x)) && (!besideY || /auto|scroll/.test(pane.y)) ? "scroll" : "";
    }
    return "";
  }
  var PAGE_FORM = "form.ms-nav-root-form";
  function shown(el) {
    return el.checkVisibility ? el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : isVisible(el);
  }
  var pageForms = rich ? Array.prototype.filter.call(doc.querySelectorAll(PAGE_FORM), shown) : [];
  var topForm = pageForms[pageForms.length - 1] || null;
  function behindTopPage(el) {
    var form = topForm && el.closest(PAGE_FORM);
    return !!form && form !== topForm;
  }
  /**
   * Business Central cells. Returns false to leave the element out: calculated cells, every blank
   * line after the first one, sort buttons of an editable grid, and all but one cell of a list row.
   */
  function describeCell(entry, el, grid, listRows) {
    var readCell = el.tagName.toLowerCase() === "span" || entry.role === "gridcell";
    if (grid.info.heads.indexOf(grid.rowElement) !== -1) {
      var whole = grid.grid.closest("[role=grid],[role=treegrid]") || grid.grid;
      return entry.role !== "columnheader" && !whole.querySelector("[role=gridcell] input:not([type=checkbox])");
    }
    if (grid.info.editable.size === 0) {
      var first = !listRows.has(grid.rowElement);
      if (readCell && (!first || grid.rowLabel === "blank row")) return false;
      listRows.add(grid.rowElement);
      return true;
    }
    if (grid.rowLabel === "blank row" && grid.info.firstBlank !== grid.rowElement) return false;
    if ((readCell || grid.rowLabel === "blank row") && !grid.info.editable.has(grid.index)) return false;
    if (entry.role !== "textbox" && !readCell) return true;
    entry.role = "textbox";
    entry.name = grid.column || entry.name;
    if (readCell) entry.opensRow = true;
    return true;
  }
  function errorText(el) {
    var box = el.closest(".ms-nav-edit-control-container,[role=gridcell],td") || el.parentElement;
    var icon = box && box.querySelector(".ms-nav-validationicon-error[aria-label]");
    if (icon) return clip(icon.getAttribute("aria-label"), 300);
    var ids = ((el.getAttribute("aria-errormessage") || "") + " " + (el.getAttribute("aria-describedby") || "")).split(/\s+/).filter(function (id) { return id && !/-suggestion-description$/.test(id); });
    var said = clean(ids.map(function (id) { var n = doc.getElementById(id); return n && shown(n) ? n.innerText : ""; }).join(" "));
    return clip(said || (topForm ? "" : el.validationMessage || "the page marks this value as not valid"), 300);
  }
  function readErrors() {
    var found = [];
    Array.prototype.forEach.call(doc.querySelectorAll("[aria-invalid=true],.ms-nav-has-validation-error input"), function (el) {
      if (behindTopPage(el) || !shown(el) || (modal && !modal.contains(el)) || found.some(function (f) { return f.el === el; })) return;
      var message = errorText(el);
      if (!message) return;
      var grid = gridContext(el);
      found.push({ el: el, field: (grid && grid.column) || nameOf(el, roleOf(el)), row: grid ? grid.row : 0, message: message });
    });
    if (!found.length) {
      Array.prototype.forEach.call(doc.querySelectorAll(".validation-pane-container .ms-nav-validationpanel-text"), function (el) {
        if (shown(el) && clean(el.innerText)) found.push({ el: el, field: "", row: 0, message: clip(el.innerText, 300) });
      });
    }
    return found;
  }
  function readNotices() {
    var out = [];
    Array.prototype.forEach.call(doc.querySelectorAll("[role=alert],.notification-panel:not(.not-visible)"), function (el) {
      var text = clip(el.innerText, 200);
      if (text && shown(el) && !behindTopPage(el) && out.indexOf(text) === -1) out.push(text);
    });
    return out.slice(0, 3);
  }
  function hidesMenu(el) {
    var popup = el.getAttribute("aria-haspopup");
    if (popup && popup !== "false" && el.getAttribute("aria-expanded") !== "true") return true;
    var scope = el.closest("li") || el.parentElement;
    if (!scope || scope === doc.body) return false;
    var menus = scope.querySelectorAll("ul,[role=menu],[class*='menu' i],[class*='dropdown' i]");
    for (var i = 0; i < menus.length; i++) {
      if (menus[i].contains(el) || isVisible(menus[i])) continue;
      if (menus[i].querySelector("a,button,[role=menuitem]")) return true;
    }
    return false;
  }
  function mainScroller() {
    var root = doc.scrollingElement || doc.documentElement;
    if (root.scrollHeight - vh > 2) return root;
    var best = null;
    var bestArea = vw * vh * 0.15;
    var all = (modal || doc).querySelectorAll("*");
    for (var i = 0; i < all.length; i++) {
      var node = all[i];
      if (node.scrollHeight <= node.clientHeight + 8) continue;
      var area = node.clientWidth * node.clientHeight;
      if (area <= bestArea || !/auto|scroll|overlay/.test(win.getComputedStyle(node).overflowY) || !isVisible(node)) continue;
      best = node;
      bestArea = area;
    }
    return best || root;
  }
  var modal = rich ? topModal() : null;

  // Collect from the document and any open shadow roots.
  var nodes = [];
  function collect(root) {
    var list = root.querySelectorAll(selector);
    for (var i = 0; i < list.length; i++) nodes.push(list[i]);
    var all = root.querySelectorAll("*");
    for (var j = 0; j < all.length; j++) if (all[j].shadowRoot) collect(all[j].shadowRoot);
  }
  collect(doc);

  var seen = new Set();
  var elements = [];
  var listRows = new Set();
  var errors = rich ? readErrors() : [];
  for (var k = 0; k < nodes.length; k++) {
    var el = nodes[k];
    if (seen.has(el)) continue;
    seen.add(el);
    var role = roleOf(el);
    if (role === "hidden" || (role === "option" && (!rich || el.tagName.toLowerCase() === "option"))) continue;
    if (el.tagName.toLowerCase() === "label" && el.control) continue; // label duplicates its control
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    if (el.closest("[aria-hidden=true]")) continue;
    if (modal && !composedContains(modal, el)) continue;
    if (topForm && (behindTopPage(el) || el.matches(".ms-nav-edit-control-caption"))) continue;
    var grid = rich ? gridContext(el) : null;
    var collapsed = !!grid && grid.cell.getClientRects().length > 0 && grid.cell.getBoundingClientRect().width < 2 && el.matches("input,textarea,[role=textbox]") && shown(el);
    if (!collapsed && !isVisible(el) && !(rich && role === "file")) continue;
    var searchResult = topForm && topForm.matches(".ms-nav-pagesearch") ? el.closest("[role=gridcell]") : null;
    if (searchResult && searchResult !== el) continue;
    if (rich && role === "gridcell" && !searchResult && el.querySelector("a[href],button,input,select,textarea,[role=button],[role=checkbox],[role=textbox],[role=combobox]")) continue;
    var rect = el.getBoundingClientRect();
    var entry = {
      role: role,
      tag: el.tagName.toLowerCase(),
      name: nameOf(el, role),
      inViewport: rect.bottom > 0 && rect.top < vh && rect.right > 0 && rect.left < vw,
      top: Math.round(rect.top + win.scrollY),
      el: el,
    };
    if (rich) {
      var hiddenBy = outOfSight(el, collapsed ? grid.cell.getBoundingClientRect() : rect, grid);
      if (hiddenBy) entry.inViewport = false;
      var focusable = topForm && grid && el.matches("input,textarea");
      if (entry.inViewport && !focusable && !/^(checkbox|radio|switch|file)$/.test(role) && isCovered(el, rect)) continue;
      if (topForm && grid && !describeCell(entry, el, grid, listRows)) continue;
      role = entry.role;
      if (grid) {
        entry.column = grid.column;
        entry.row = grid.row;
        entry.rowLabel = grid.rowLabel;
      }
      if (hidesMenu(el)) entry.hoverable = true;
      if (el.draggable && !/^(a|img)$/i.test(el.tagName) || el.getAttribute("draggable") === "true" || /drag|sortable/i.test(el.getAttribute("aria-roledescription") || "")) entry.draggable = true;
      if (el.matches(DROP_ZONE)) entry.droppable = true;
      if (doc.activeElement === el) entry.focused = true;
      if (role === "file") entry.value = Array.prototype.map.call(el.files || [], function (f) { return f.name; }).join(", ");
    }
    if (role === "link") {
      var href = el.getAttribute("href") || "";
      entry.href = clip(href, 120);
    }
    if (role === "textbox") {
      entry.editable = true;
      entry.inputType = (el.getAttribute("type") || (el.isContentEditable ? "contenteditable" : el.tagName.toLowerCase())).toLowerCase();
      entry.placeholder = clip(el.getAttribute("placeholder") || "", 60);
      var rawValue = el.isContentEditable ? el.innerText : (el.value || "");
      entry.value = entry.inputType === "password" ? (rawValue ? "(hidden)" : "") : clip(rawValue, 60);
      entry.required = !!el.required;
      if (topForm && el.closest(PAGE_FORM) && !el.closest(".ms-nav-pagesearch") && entry.inputType !== "search" && el.getAttribute("role") !== "searchbox") entry.commits = true;
      if (entry.opensRow || (topForm && grid)) entry.inputType = "text";
      if (topForm && entry.inputType === "span") {
        entry.inputType = "text";
        entry.value = clip(el.innerText, 60);
      }
      if (entry.opensRow) entry.value = clip(el.innerText, 60);
      else if (rich && (el.readOnly || el.getAttribute("aria-readonly") === "true")) {
        entry.editable = false;
        entry.readOnly = true;
      }
    }
    if (role === "select") {
      entry.selectable = true;
      entry.options = Array.prototype.slice.call(el.options || [], 0, 50).map(function (o) { return { value: o.value, label: clip(o.label || o.text, 60) }; });
      entry.value = el.value;
      var selected = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
      entry.selectedLabel = selected ? clip(selected.label || selected.text, 60) : "";
    }
    if (role === "checkbox" || role === "radio") {
      entry.checked = !!el.checked || el.getAttribute("aria-checked") === "true";
    }
    entry.clickable = role !== "textbox" || entry.inputType === "contenteditable" || entry.readOnly ? true : false;
    if (rich && role === "file") entry.clickable = false;
    for (var x = 0; x < errors.length; x++) if (errors[x].el === el) entry.error = errors[x].message;
    if (entry.opensRow) entry.place = grid;
    elements.push(entry);
  }
  // Goal-aware ordering (deterministic, in code): elements whose name/href mention goal keywords come first,
  // so a relevant link far down a long page is still offered instead of being truncated away.
  // Keywords that match a large share of elements carry no signal and are ignored.
  if (keywords.length && elements.length) {
    var counts = keywords.map(function () { return 0; });
    var hay = elements.map(function (e) { return ((e.name || "") + " " + (e.href || "") + " " + (e.placeholder || "") + " " + (e.column || "")).toLowerCase(); });
    for (var h = 0; h < hay.length; h++) for (var q = 0; q < keywords.length; q++) if (hay[h].indexOf(keywords[q]) !== -1) counts[q]++;
    var useful = keywords.filter(function (_, q) { return counts[q] > 0 && counts[q] <= Math.max(3, elements.length * 0.25); });
    for (var g = 0; g < elements.length; g++) {
      var score = 0;
      for (var u = 0; u < useful.length; u++) if (hay[g].indexOf(useful[u]) !== -1) score += 1;
      elements[g].keywordHits = score;
    }
  }
  // Keyword hits first, then viewport, then document position.
  elements.sort(function (a, b) { return (b.keywordHits || 0) - (a.keywordHits || 0) || (a.inViewport === b.inViewport ? 0 : a.inViewport ? -1 : 1) || a.top - b.top; });
  var total = elements.length;
  var omitted = Math.max(0, total - offset - maxCandidates);
  elements = elements.slice(offset, offset + maxCandidates);
  var registry = new Map();
  var lines = new Map();
  function lineOf(place) {
    var body = place.grid;
    var number = place.row - 1;
    return {
      label: place.rowLabel,
      index: place.index,
      current: function () {
        var rows = gridRows(body);
        return rows[number] || null;
      },
      text: rowText,
      editorIn: function (row) { var cell = row.children[place.index]; return cell ? cell.querySelector(EDITOR) : null; },
    };
  }
  function gridRows(grid) {
    grids.delete(grid);
    return gridInfo(grid).rows;
  }
  // Clear stale ids, then tag the chosen elements.
  var stale = doc.querySelectorAll("[data-jev-id]");
  for (var s = 0; s < stale.length; s++) stale[s].removeAttribute("data-jev-id");
  var out = [];
  for (var m = 0; m < elements.length; m++) {
    var e = elements[m];
    var id = "e" + (m + 1);
    e.el.setAttribute("data-jev-id", id);
    registry.set(id, e.el);
    var copy = {};
    if (e.place) lines.set(id, lineOf(e.place));
    for (var key in e) if (key !== "el" && key !== "place") copy[key] = e[key];
    copy.id = id;
    out.push(copy);
  }

  var headings = Array.prototype.slice.call(doc.querySelectorAll("h1,h2,h3"), 0, maxHeadings)
    .filter(function (h) { return isVisible(h) && !behindTopPage(h); })
    .map(function (h) { return { level: Number(h.tagName[1]), text: clip(h.innerText || h.textContent, 100) }; });
  var fullText = doc.body ? doc.body.innerText : "";
  pageForms.forEach(function (form) { if (form !== topForm) fullText = fullText.replace(form.innerText, function () { return ""; }); });
  var bodyText = clip(fullText, maxTextChars);
  var dialog = doc.querySelector("dialog[open], [role=dialog], [role=alertdialog]");
  var scrollY = win.scrollY || doc.documentElement.scrollTop || 0;
  var maxScroll = Math.max(0, (doc.documentElement.scrollHeight || 0) - vh);
  var canvas = null;
  if (rich) {
    if (topForm) dialog = Array.prototype.filter.call(doc.querySelectorAll("dialog[open],[role=dialog],[role=alertdialog]"), function (d) { return shown(d) && !behindTopPage(d); }).pop() || null;
    if (modal) dialog = modal;
    var scroller = mainScroller();
    scrollY = scroller.scrollTop;
    maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    globalThis.__jevElements = registry;
    globalThis.__jevLines = lines;
    globalThis.__jevScroller = scroller;
    Array.prototype.forEach.call(doc.querySelectorAll("canvas"), function (c) {
      var box = c.getBoundingClientRect();
      if (isVisible(c) && box.width * box.height > vw * vh * 0.3) canvas = { width: Math.round(box.width), height: Math.round(box.height) };
    });
  }
  return {
    url: location.href,
    origin: self.origin,
    title: clip(doc.title, 120),
    readyState: doc.readyState,
    viewport: { width: vw, height: vh },
    scroll: { y: Math.round(scrollY), max: Math.round(maxScroll), atTop: scrollY <= 2, atBottom: scrollY >= maxScroll - 2 },
    headings: headings,
    text: bodyText,
    dialog: dialog && isVisible(dialog) ? clip(dialog.innerText || dialog.textContent, 300) : null,
    elements: out,
    omittedElements: omitted,
    elementOffset: offset,
    totalElements: total,
    canvas: canvas,
    errors: errors.map(function (f) { return { field: f.field, row: f.row, message: f.message }; }),
    notices: rich ? readNotices() : [],
    app: topForm || (rich && doc.querySelector("iframe.designer-client-frame")) ? "business-central" : null,
  };
})
`.trim();

const BUSINESS_CENTRAL_HOST = /^https:\/\/([a-z0-9-]+\.)*businesscentral\.dynamics\.com$/i;

/** Origin of an observed document; "null" when it has none of its own, such as a sandboxed frame. */
const originOf = ({ origin, url }) => origin ?? (URL.canParse(url) ? new URL(url).origin : "null");

/**
 * Merge the per-frame observations of one tab into a single observation. Element ids of sub-frames
 * are prefixed with their frame ("f12_e3") so an action can be routed back to the right frame.
 * Elements in a frame of another site carry its `frameOrigin`; secrets and files never go there, and
 * such a frame cannot turn on the Business Central actions. `guarded` is true when any frame looks like
 * Business Central: the limits on posting, sending and pasting then apply.
 */
export function mergeFrames(frames, { maxCandidates = 100, offset = 0, maxTextChars = 3000, maxHeadings = 12 } = {}) {
  const top = frames.find((f) => f.frameId === 0)?.observation ?? frames[0].observation;
  const area = (f) => f.observation.viewport.width * f.observation.viewport.height;
  const bySize = [...frames].sort((a, b) => area(b) - area(a) || a.frameId - b.frameId);
  const home = originOf(top);
  const foreign = ({ observation }) => observation !== top && (originOf(observation) === "null" || originOf(observation) !== home);
  const elements = frames
    .flatMap((frame) => frame.observation.elements.map((el) => (frame.frameId === 0 ? el : { ...el, id: `f${frame.frameId}_${el.id}`, ...(foreign(frame) ? { frameOrigin: originOf(frame.observation) } : {}) })))
    .map((el, index) => ({ el, index }))
    .sort((a, b) => (b.el.keywordHits ?? 0) - (a.el.keywordHits ?? 0) || Number(b.el.inViewport) - Number(a.el.inViewport) || a.index - b.index)
    .map(({ el }) => el);
  const total = frames.reduce((sum, { observation }) => sum + (observation.totalElements ?? observation.elements.length), 0);
  const listed = elements.slice(offset, offset + maxCandidates);
  const scrolling = bySize.find((f) => f.observation.scroll.max > 2);
  return {
    ...top,
    text: shareText(bySize.map((f) => f.observation.text), maxTextChars),
    headings: bySize.flatMap((f) => f.observation.headings).slice(0, maxHeadings),
    dialog: bySize.map((f) => f.observation.dialog).find(Boolean) ?? null,
    canvas: bySize.map((f) => f.observation.canvas).find(Boolean) ?? null,
    errors: bySize.flatMap((f) => f.observation.errors ?? []),
    notices: bySize.flatMap((f) => f.observation.notices ?? []).slice(0, 3),
    app: bySize.filter((f) => !foreign(f) || BUSINESS_CENTRAL_HOST.test(originOf(f.observation))).map((f) => f.observation.app).find(Boolean) ?? null,
    guarded: frames.some((f) => f.observation.app),
    scroll: scrolling?.observation.scroll ?? top.scroll,
    scrollFrameId: scrolling?.frameId ?? 0,
    elements: listed,
    omittedElements: Math.max(0, total - offset - listed.length),
    elementOffset: offset,
    totalElements: total,
  };
}

/** Join texts within a budget: short ones stay whole, long ones share what is left. */
function shareText(texts, budget) {
  const wanted = texts.filter(Boolean);
  const limits = new Map();
  let left = budget;
  [...wanted.keys()]
    .sort((a, b) => wanted[a].length - wanted[b].length)
    .forEach((index, position) => {
      const limit = Math.min(wanted[index].length, Math.floor(left / (wanted.length - position)));
      limits.set(index, limit);
      left -= limit;
    });
  return wanted.map((text, index) => truncate(text, limits.get(index))).join("\n");
}

/** A JavaScript alert/confirm/prompt blocks the page: present it as a page with its buttons. */
export function dialogObservation({ url, title, javascriptDialog, okId, cancelId }) {
  const button = (id, name) => ({ id, role: "button", tag: "button", name, inViewport: true, top: 0, clickable: true });
  return {
    url,
    title,
    readyState: "complete",
    viewport: { width: 0, height: 0 },
    scroll: { y: 0, max: 0, atTop: true, atBottom: true },
    headings: [],
    text: "",
    dialog: `Browser ${javascriptDialog.type} dialog: ${javascriptDialog.message}`,
    elements: [button(okId, "OK"), ...(javascriptDialog.type === "alert" ? [] : [button(cancelId, "Cancel")])],
    omittedElements: 0,
    elementOffset: 0,
    totalElements: 2,
    canvas: null,
  };
}

const KEYWORD_STOPWORDS = new Set(["the","and","for","with","from","into","then","that","this","page","open","click","find","goal","site","website","link","button","about","after","before","which","where","when","what","your","their","there","here","make","show","view","goto","navigate","reach","using","use","its","are","was","has","have","not","but","all","any","one","two","new","get","see","its"]);

/** Goal + input tokens (≥3 chars, no stopwords) used to prioritise candidate elements in code. */
export function keywordsFor(goal, inputs = {}, secretKeys = []) {
  const text = [goal, ...Object.entries(inputs).filter(([k]) => !secretKeys.includes(k)).map(([, v]) => String(v))].join(" ");
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}'-]{2,}/gu) ?? [];
  const out = [];
  for (const t of tokens) if (!KEYWORD_STOPWORDS.has(t) && !out.includes(t)) out.push(t);
  return out.slice(0, 40);
}

/** Expression string that evaluates to the observation JSON in the page. */
export function enumeratorExpression(opts = {}) {
  return `(${ENUMERATOR_SOURCE})(${JSON.stringify(opts)})`;
}

/** One-line human/model description of an element, used as a Choice option description. */
export function describeElement(el) {
  const where = el.row ? ` in ${el.column ? `column '${el.column}', ` : ""}row ${el.row} (${el.rowLabel})` : "";
  const flags = [el.readOnly ? "read-only" : "", el.focused ? "focused" : "", el.draggable ? "draggable" : "", el.droppable ? "drop zone" : ""].filter(Boolean);
  const frame = el.frameOrigin ? ` in a frame from ${el.frameOrigin === "null" ? "an unknown site" : el.frameOrigin}` : "";
  return `${describeControl(el)}${where}${frame}${flags.length ? ` [${flags.join(", ")}]` : ""}${el.error ? ` [ERROR: ${el.error}]` : ""}`;
}

function describeControl(el) {
  const name = el.name ? `'${el.name}'` : "(unnamed)";
  switch (el.role) {
    case "link":
      return `link ${name}${el.href ? ` → ${el.href}` : ""}`;
    case "textbox": {
      const bits = [];
      if (el.inputType && !["text", "contenteditable", "textarea"].includes(el.inputType)) bits.push(`type ${el.inputType}`);
      if (el.placeholder) bits.push(`placeholder "${el.placeholder}"`);
      bits.push(el.value ? `current value "${el.value}"` : "empty");
      if (el.required) bits.push("required");
      return `text field ${name} (${bits.join(", ")})`;
    }
    case "select": {
      const current = el.selectedLabel && el.value !== "" ? `currently "${el.selectedLabel}"` : "nothing selected yet";
      return `dropdown ${name} (${current}; options: ${(el.options ?? []).map((o) => o.label || o.value).slice(0, 12).join(" | ")}${el.options?.length > 12 ? " | …" : ""})`;
    }
    case "checkbox":
    case "radio":
      return `${el.role} ${name} (${el.checked ? "checked" : "unchecked"})`;
    case "file":
      return `file upload ${name} (${el.value ? `selected: ${el.value}` : "no file selected"})`;
    case "button":
      return `button ${name}`;
    default:
      return `${el.role} ${name}`;
  }
}

/** Stable fingerprint of an element across observations (ids are per-observation). */
export function elementFingerprint(el) {
  return [el.role, el.name, el.href ?? "", el.placeholder ?? "", el.inputType ?? "", ...(el.row ? [el.column, el.row] : [])].join("|");
}

/**
 * Hash used for loop / no-change detection. Includes the viewport (scroll bucket + which elements
 * are visible) so a scroll that reveals something counts as a change, while scrolling at the end
 * of the page does not.
 */
export function observationHash(obs) {
  return sha256({
    url: obs.url,
    title: obs.title,
    text: obs.text,
    dialog: obs.dialog,
    errors: (obs.errors ?? []).map(describeError),
    scroll: Math.round((obs.scroll?.y ?? 0) / 40),
    elements: obs.elements.map((el) => [el.role, el.name, el.href, el.value, el.checked, el.inViewport ? 1 : 0]),
  });
}

/** "Customer No.: blocked" or "No. (row 2): does not exist". */
export function describeError({ field, row, message }) {
  return `${field ? `${field}${row ? ` (row ${row})` : ""}: ` : ""}${message}`;
}

/** The `page` object the model sees. Keep it small and named. */
export function pageStateForModel(obs) {
  return {
    url: obs.url,
    title: obs.title,
    headings: obs.headings.map((h) => `${"#".repeat(h.level)} ${h.text}`),
    dialog: obs.dialog,
    ...(obs.errors?.length ? { errors: obs.errors.map(describeError) } : {}),
    ...(obs.notices?.length ? { notices: obs.notices } : {}),
    scroll_position: obs.scroll.max <= 0 ? "page fits in the viewport" : obs.scroll.atTop ? "at the top; more content below" : obs.scroll.atBottom ? "at the bottom; content above" : "in the middle; content above and below",
    visible_text: truncate(obs.text, 4000),
    elements: obs.elements.map((el) => ({ id: el.id, description: describeElement(el), in_viewport: el.inViewport })),
    omitted_elements: obs.omittedElements,
  };
}

/** Compact summary of an observation for journals and "previous page" state. */
export function summarizeObservation(obs, chars = 500) {
  return { url: obs.url, title: obs.title, text_excerpt: truncate(obs.text, chars), element_count: obs.elements.length };
}
