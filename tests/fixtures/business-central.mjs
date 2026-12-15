/**
 * A small imitation of the Business Central web client, built from what the real one does: a shell
 * with the client in an iframe, an idle flag, stacked pages, grid columns that shrink to zero when
 * scrolled away and return when their editor gets the focus, editors only in the current line, and
 * values that are checked a moment after leaving the field. The customer card (page 21) sends a value
 * only when another field gets the focus.
 */
const style = `<style>
  body{margin:0;font:13px sans-serif;overflow:hidden} form{position:absolute;inset:0;background:#fff;padding:10px;overflow:auto}
  .grid-box{width:430px;overflow:hidden} table{border-collapse:collapse;table-layout:fixed;width:max-content}
  td,th{height:26px;padding:0;overflow:hidden;transition:width .1s;border:0} td input,td span{display:block;width:100%;height:24px;box-sizing:border-box}
</style>`;

const client = (pageId, create) => `<!doctype html><html><head><meta charset="utf-8"><title>Client</title>${style}</head><body>
<form class="ms-nav-root-form" aria-label="Sales Orders"><h1>Sales Orders</h1>
  <table role="grid"><tr role="row"><th role="columnheader" abbr="No.">No.</th><th role="columnheader" abbr="Customer">Customer</th></tr>
  <tr role="row"><td role="gridcell" style="width:90px"><a href="#o1">101020</a></td><td role="gridcell" style="width:200px"><span role="textbox" aria-readonly="true">Alpine Ski House</span></td></tr></table>
  <button type="button">New</button></form>
${pageId === "42" ? `<form class="ms-nav-root-form" id="card" aria-label="Sales Order"><button type="button" title="Back" id="back">&#xE72B;</button><button type="button" title="Delete">&#xE74D;</button><label>Status <span role="textbox" aria-readonly="true" aria-label="Status">Open</span></label><h1>Sales Order ${create ? "new" : ""}</h1>
  <button type="button">Post...</button><button type="button">Release</button>
  <div class="validation-pane-container" hidden><div class="ms-nav-validationpanel-text">The page has an error.</div></div>
  <div class="ms-nav-edit-control-container"><a role="button" tabindex="0" class="ms-nav-edit-control-caption">Customer No.</a><div class="edit-container"><input id="customer" aria-label="Customer No."></div></div>
  <div style="height:900px"></div>
  <div class="grid-box" role="grid"><table><tr role="row"><th role="columnheader" abbr="Type" tabindex="0"><a role="button" tabindex="0">Type</a></th></tr></table><table id="lines"></table></div><p id="saved"></p></form>` : ""}
${pageId === "21" ? `<form class="ms-nav-root-form" id="contact" aria-label="Customer Card"><h1>Customer Card</h1><button type="button" onclick="document.title='pasted'">Auto paste ready</button><button type="button">Suggest a value for this field and related fields in this FastTab. (Alt+I)</button>
  ${["Name", "Post Code", "Phone No.", "Email", "Home Page"].map((name) => `<div class="ms-nav-edit-control-container"><label>${name} <input type="${name === "Email" ? "email" : "text"}" aria-label="${name}"></label></div>`).join("")}<p id="card-saved"></p></form>` : ""}
<script>
  let pending = 0;
  window.DN = { ExecutionContext: { Instance: { IsIdle: () => pending === 0 } } };
  const server = (ms, work) => { pending += 1; setTimeout(() => { work(); pending -= 1; }, ms); };
  const columns = [["Type", 100], ["No.", 100], ["Description", 160], ["Location Code", 110], ["Quantity", 110], ["Reserved Quantity", 110], ["Shipment Date", 110]];
  const data = [["Item", "", "", "", "", "", ""], ...Array.from({ length: 3 }, () => Array(7).fill(""))];
  const items = { "1896-S": "ATHENS Desk", "1900-S": "PARIS Guest Chair" };
  let current = 0, first = 1;
  const table = document.getElementById("lines");
  const lineRows = () => [...table.querySelectorAll("[role=row]")];
  const widths = () => { for (const row of lineRows()) [...row.cells].forEach((cell, i) => { cell.style.width = (i > 0 && i < first ? 0 : columns[i][1]) + "px"; }); };
  const reveal = (i) => {
    if (i === 0) return;
    if (i < first) first = i;
    while (first < i && columns[0][1] + columns.slice(first, i + 1).reduce((sum, c) => sum + c[1], 0) > 430) first += 1;
    widths();
  };
  const save = () => { document.getElementById("saved").textContent = "Saved: " + document.getElementById("customer").value + " " + data.filter((r) => r[1]).map((r) => r[1] + "x" + r[4] + (r[6] ? "@" + r[6] : "")).join(";"); };
  const focusCell = (r, c) => lineRows()[r + 1]?.cells[c]?.querySelector("input")?.focus();
  const render = () => {
    table.replaceChildren();
    if (!document.getElementById("tip")) document.querySelector(".grid-box").insertAdjacentHTML("afterbegin", '<div id="tip" style="position:absolute;z-index:5;background:#eee;display:none"></div>');
    const filler = document.createElement("tr"); filler.innerHTML = "<td></td>"; filler.style.display = "none";
    const head = table.insertRow(); head.setAttribute("role", "row");
    for (const [name] of columns) { const th = document.createElement("th"); th.setAttribute("role", "columnheader"); th.setAttribute("abbr", name); th.innerHTML = '<a role="button" tabindex="0">' + name + "</a>"; head.append(th); }
    data.forEach((row, r) => {
      const tr = table.insertRow(); tr.setAttribute("role", "row");
      row.forEach((value, c) => {
        const td = tr.insertCell(); td.setAttribute("role", "gridcell");
        if (c === 5) return;
        if (r !== current) {
          const span = document.createElement("span"); span.setAttribute("role", "textbox"); span.setAttribute("aria-readonly", "true");
          if (!value) span.setAttribute("aria-label", "(Blank)");
          span.textContent = value; td.append(span);
          td.addEventListener("mousedown", (event) => {
            if (!event.isTrusted) return;
            event.preventDefault();
            server(250, () => { current = r; if (!data[r][0]) data[r][0] = "Item"; render(); focusCell(r, c); });
          });
          return;
        }
        const input = document.createElement("input"); input.value = value; td.append(input);
        if (c === 1 || c === 4) { input.required = true; if (!value) input.setAttribute("aria-invalid", "true"); }
        input.addEventListener("focus", () => { reveal(c); if (c === 6) setTimeout(() => { const b = td.getBoundingClientRect(); document.getElementById("tip").style.cssText += ";display:block;position:fixed;left:" + b.left + "px;top:" + b.top + "px;width:" + b.width + "px;height:" + b.height + "px"; }, 60); else document.getElementById("tip").style.display = "none"; });
        input.addEventListener("change", () => { const typed = input.value; server(200, () => {
          if (c === 1 && !items[typed]) { td.classList.add("ms-nav-has-validation-error"); input.setAttribute("aria-invalid", "true"); const icon = document.createElement("i"); icon.className = "ms-nav-validationicon-error"; icon.setAttribute("aria-label", " The item " + typed + " does not exist."); td.append(icon); return; }
          row[c] = typed; if (c === 4) input.removeAttribute("aria-invalid");
          if (c === 1) { row[2] = items[typed]; lineRows()[r + 1].cells[2].querySelector("input, span").value = items[typed]; td.querySelector("i")?.remove(); input.removeAttribute("aria-invalid"); td.classList.remove("ms-nav-has-validation-error"); }
          save();
        }); });
      });
    });
    table.tBodies[0].prepend(filler);
    widths();
  };
  let unsent = null;
  for (const input of document.querySelectorAll("#contact input")) {
    input.addEventListener("change", () => { unsent = input; });
    input.addEventListener("focus", () => unsent && unsent !== input && server(150, () => { unsent = null; document.getElementById("card-saved").textContent = "Saved: " + [...document.querySelectorAll("#contact input")].map((i) => i.value).join("|"); }));
  }
  if (table) {
    render();
    const customer = document.getElementById("customer");
    customer.addEventListener("change", () => server(300, () => {
      const box = customer.parentElement; const blocked = customer.value === "10000";
      box.querySelector("i")?.remove();
      document.querySelector(".validation-pane-container").hidden = !blocked;
      if (blocked) { customer.setAttribute("aria-invalid", "true"); const icon = document.createElement("i"); icon.className = "ms-nav-validationicon-error"; icon.setAttribute("aria-label", " Customer 10000 is blocked"); box.prepend(icon); }
      else { customer.removeAttribute("aria-invalid"); save(); }
    }));
    document.getElementById("back").onclick = () => server(200, () => document.getElementById("card").remove());
  }
  addEventListener("keydown", (event) => {
    if (!event.altKey || event.key !== "q") return;
    server(200, () => {
      document.body.insertAdjacentHTML("beforeend", '<form role="dialog" class="ms-nav-root-form ms-nav-pagesearch" onsubmit="return false"><input aria-label="Tell me what you want to do."><div role="grid"><div role="row"><div role="presentation" id="hits"></div></div></div></form>');
      const field = document.querySelector(".ms-nav-pagesearch input");
      field.focus();
      field.oninput = () => server(200, () => { document.getElementById("hits").innerHTML = '<div role="gridcell" style="width:300px"><div>' + field.value + '</div><div>Lists</div><button type="button" style="opacity:0">&#xE718;</button></div>'; document.querySelector("#hits div div").onclick = () => { top.location.href = "/bc?company=My%20Company&page=777"; }; });
    });
  });
</script></body></html>`;

/** Serves "/bc?company=…&page=…&mode=Create"; returns undefined for any other path. */
export function businessCentralPage(url) {
  const pageId = url.searchParams.get("page");
  const create = url.searchParams.get("mode") === "Create";
  if (url.pathname === "/bc-client") return client(pageId, create);
  if (url.pathname !== "/bc") return undefined;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Page ${pageId}${create ? " new" : ""}</title></head><body style="margin:0"><header style="height:40px">Business Central</header>
<script>window.BC = { ExecutionContext: { Instance: { IsIdle: () => true } } }; setTimeout(() => { const f = document.createElement("iframe"); f.className = "designer-client-frame"; f.style.cssText = "border:0;width:100%;height:600px"; f.src = "/bc-client" + location.search; document.body.append(f); }, 600);</script></body></html>`;
}
