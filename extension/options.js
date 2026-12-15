const $ = (id) => document.getElementById(id);
const LABELS = { connected: "Connected to jev-browser", offline: "Waiting for jev-browser", unpaired: "Not paired yet", rejected: "Pairing rejected" };

async function render() {
  const { port = 47615, token = "" } = await chrome.storage.local.get(["port", "token"]);
  if (document.activeElement !== $("port")) $("port").value = port;
  if (document.activeElement !== $("token")) $("token").value = token;
  const { status = "offline", detail = "" } = await chrome.storage.session.get(["status", "detail"]);
  $("status").className = `status ${status}`;
  $("status").textContent = `${LABELS[status] ?? status}${detail ? ` — ${detail}` : ""}`;
}

$("save").addEventListener("click", async () => {
  const port = Number($("port").value) || 47615;
  await chrome.storage.local.set({ port, token: $("token").value.trim() });
  render();
});

chrome.storage.onChanged.addListener(render);
render();
