document.addEventListener("focusin", (event) => {
  if (event.target.type !== "email" || document.querySelector("field-overlay")) return;
  const host = document.createElement("field-overlay");
  const frame = document.createElement("iframe");
  frame.src = chrome.runtime.getURL("box.html");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:80px;height:40px;border:0";
  host.attachShadow({ mode: "closed" }).append(frame);
  document.body.append(host);
});
