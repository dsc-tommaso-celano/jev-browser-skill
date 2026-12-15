import http from "node:http";
import { businessCentralPage } from "./business-central.mjs";

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

const GRID = `
<h1>Sales Order</h1>
<table role="grid"><thead><tr role="row"><th role="columnheader" abbr="Type">Type</th><th role="columnheader" abbr="No.">No.</th><th role="columnheader" abbr="Quantity">Quantity</th></tr></thead>
<tbody id="lines"></tbody></table><p id="saved"></p>
<script>
  const data = [["Item", "", ""], ["Item", "", ""]];
  const save = () => { document.getElementById("saved").textContent = "Saved: " + data.map((row) => row.join(",")).join(";"); };
  const body = document.getElementById("lines");
  data.forEach((row) => {
    const tr = body.insertRow();
    tr.setAttribute("role", "row");
    row.forEach((value, column) => {
      const td = tr.insertCell();
      td.setAttribute("role", "gridcell");
      td.style.cssText = "min-width:80px;height:24px;border:1px solid #ccc";
      td.textContent = value;
      td.addEventListener("mousedown", (event) => {
        if (!event.isTrusted || td.querySelector("input")) return;
        event.preventDefault();
        const input = document.createElement("input");
        input.value = row[column];
        td.replaceChildren(input);
        input.focus();
        input.addEventListener("blur", () => { row[column] = input.value; td.textContent = input.value; save(); });
      });
    });
  });
</script>`;

const PAGES = {
  "/inner": page("Inner", `<h2>Inner page</h2><p>Text inside the frame</p><button onclick="document.getElementById('out').textContent='clicked trusted=' + event.isTrusted">Inner button</button><input aria-label="Inner field" oninput="document.getElementById('typed').textContent='typed ' + this.value + ' trusted=' + event.isTrusted"><p id="out"></p><p id="typed"></p>`),
  "/shadow": page("Shadow", `<div id="host"></div><p id="out"></p><script>const r=document.getElementById("host").attachShadow({mode:"open"});r.innerHTML="<button>Shadow button</button>";r.querySelector("button").onclick=()=>{document.getElementById("out").textContent="shadow clicked"};</script>`),
  "/opener": page("Opener", `<a href="/popup" target="_blank" rel="noopener">Open details</a><button onclick="window.open('/popup')">Open window</button>`),
  "/unsaved": page("Unsaved", `<input aria-label="Note"><script>addEventListener("beforeunload", (event) => event.preventDefault())</script>`),
  "/popup": page("Popup", `<h1>Details page</h1>`),
  "/hover": page("Hover", `<style>li ul{display:none}li:hover ul{display:block}</style><ul><li><a href="#top">Products menu</a><ul><li><a href="/popup">Hidden item</a></li></ul></li></ul>`),
  "/upload": page("Upload", `<input type="file" aria-label="Invoice" style="display:none" onchange="this.files[0].text().then((t)=>{document.getElementById('out').textContent='got '+this.files[0].name+': '+t})"><p id="out"></p>`),
  "/drag": page("Drag", `<div draggable="true" id="card" style="width:100px;height:30px;background:#ccc" ondragstart="event.dataTransfer.setData('text','card')">Card</div><div class="dropzone" style="width:200px;height:80px;border:1px solid" ondragover="event.preventDefault()" ondrop="document.getElementById('out').textContent='dropped '+event.dataTransfer.getData('text')">Done column</div><div id="knob" tabindex="0" aria-roledescription="draggable item" style="width:60px;height:30px;background:#9cf">Knob</div><p id="out"></p><script>const k=document.getElementById("knob");let on=false;k.onpointerdown=()=>{on=true};window.onpointerup=(e)=>{if(on&&document.elementFromPoint(e.clientX,e.clientY).className==="dropzone")document.getElementById("out").textContent="knob dropped trusted="+e.isTrusted;on=false};</script>`),
  "/scroller": page("Scroller", `<style>html,body{margin:0;height:100%;overflow:hidden}</style><div id="pane" style="height:100vh;overflow:auto"><button>First</button><div style="height:3000px"></div><button>Last</button></div>`),
  "/modal": page("Modal", `<button>Behind</button><button style="position:absolute;top:200px;left:20px">Covered</button><div style="position:fixed;inset:0;background:#0006"></div><div role="dialog" aria-modal="true" aria-label="Question" style="position:fixed;top:80px;left:80px;background:#fff;padding:20px"><button>Yes</button></div>`),
  "/confirm": page("Confirm", `<button onclick="document.getElementById('out').textContent=confirm('Delete it?')?'deleted':'kept'">Delete</button><p id="out"></p>`),
  "/grid": page("Grid", GRID),
  "/many": page("Many", Array.from({ length: 400 }, (_, i) => `<button>Choice ${i + 1}</button>`).join("")),
};

/** Pages that exercise what only the extension backend supports; "/frames" embeds another origin. */
export function createBridgeSite() {
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const { port } = server.address();
    const embed = (inner) => page("Outer", `<h1>Outer page</h1><div style="height:40px"></div><iframe src="http://localhost:${port}${inner}" style="width:700px;height:300px;margin-left:50px;border:5px solid"></iframe>`);
    const html = path === "/frames" ? embed("/inner") : path === "/nested" ? embed("/middle") : path === "/middle" ? `<iframe src="http://127.0.0.1:${port}/inner" style="width:500px;height:200px;margin:30px"></iframe>` : path === "/grid-frame" ? embed("/grid") : (PAGES[path] ?? businessCentralPage(new URL(req.url, "http://x")));
    res.writeHead(html ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(html ?? "not found");
  });
  return {
    async listen() {
      await new Promise((resolve) => server.listen(0, resolve));
      this.baseUrl = `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(resolve);
    }),
  };
}
