/**
 * What Jev knows about Dynamics 365 Business Central: the standard pages it can open by number (the
 * way page scripting navigates), and the actions that must never happen by accident.
 * Page numbers are checked against the Base Application 29.1 symbols.
 */
export const APP = "business-central";

/** Standard lists, journals and setup pages: page number -> name. */
export const PAGES = Object.freeze({
  22: "Customers",
  5052: "Contacts",
  9300: "Sales Quotes",
  9305: "Sales Orders",
  9301: "Sales Invoices",
  9302: "Sales Credit Memos",
  9304: "Sales Return Orders",
  9303: "Blanket Sales Orders",
  142: "Posted Sales Shipments",
  143: "Posted Sales Invoices",
  144: "Posted Sales Credit Memos",
  27: "Vendors",
  9306: "Purchase Quotes",
  9307: "Purchase Orders",
  9308: "Purchase Invoices",
  9309: "Purchase Credit Memos",
  9311: "Purchase Return Orders",
  9310: "Blanket Purchase Orders",
  145: "Posted Purchase Receipts",
  146: "Posted Purchase Invoices",
  147: "Posted Purchase Credit Memos",
  31: "Items",
  15: "Locations",
  5742: "Transfer Orders",
  40: "Item Journals",
  38: "Item Ledger Entries",
  7332: "Warehouse Receipts",
  7339: "Warehouse Shipments",
  902: "Assembly Orders",
  9325: "Firm Planned Production Orders",
  9326: "Released Production Orders",
  9327: "Finished Production Orders",
  16: "Chart of Accounts",
  20: "General Ledger Entries",
  39: "General Journals",
  254: "Purchase Journals",
  255: "Cash Receipt Journals",
  256: "Payment Journals",
  371: "Bank Accounts",
  25: "Customer Ledger Entries",
  29: "Vendor Ledger Entries",
  5601: "Fixed Assets",
  77: "Resources",
  89: "Projects (jobs)",
  5201: "Employees",
  9317: "Service Quotes",
  9318: "Service Orders",
  344: "Find entries (Navigate)",
  1: "Company Information",
  118: "General Ledger Setup",
  459: "Sales & Receivables Setup",
  460: "Purchases & Payables Setup",
  461: "Inventory Setup",
});

/** Cards and documents that open empty, ready for a new record: page number -> name. */
export const NEW_RECORDS = Object.freeze({
  41: "Sales Quote",
  42: "Sales Order",
  43: "Sales Invoice",
  44: "Sales Credit Memo",
  6630: "Sales Return Order",
  49: "Purchase Quote",
  50: "Purchase Order",
  51: "Purchase Invoice",
  52: "Purchase Credit Memo",
  6640: "Purchase Return Order",
  5740: "Transfer Order",
});

const PAGE_NAME_INPUT = /^((bc|target)_)?(page|pagina)(_name)?$/i;

/**
 * Choice options of the `open_page` action.
 * Keys: "page_<number>", "new_<number>", or "search_<input key>". When the caller names the page,
 * that page is the only choice.
 */
export function pageChoices({ url, inputs = {}, secretKeys = [] }) {
  const current = new URL(url).searchParams.get("page");
  const named = Object.keys(inputs).filter((key) => !secretKeys.includes(key) && PAGE_NAME_INPUT.test(key));
  if (named.length) {
    return Object.fromEntries(
      named.map((key) => {
        const wanted = String(inputs[key]).trim();
        const [id] = Object.entries(PAGES).find(([, name]) => name.toLowerCase() === wanted.toLowerCase()) ?? [];
        return id ? [`page_${id}`, `The page ${wanted}, named in inputs.${key}`] : [`search_${key}`, `Search Business Central for the page named in inputs.${key}: "${wanted}"`];
      }),
    );
  }
  return {
    ...Object.fromEntries(Object.entries(NEW_RECORDS).map(([id, name]) => [`new_${id}`, `A new, empty ${name}`])),
    ...Object.fromEntries(
      Object.entries(PAGES)
        .filter(([id]) => id !== current)
        .map(([id, name]) => [`page_${id}`, `The page ${name}`]),
    ),
  };
}

/**
 * The `open_page` choice for the page the caller named, or null when it is already on screen.
 * Opening it needs no judgment, so a run does it first.
 */
export function namedPage({ url, title, inputs, secretKeys }) {
  const key = Object.keys(inputs).find((name) => !secretKeys.includes(name) && PAGE_NAME_INPUT.test(name));
  if (!key) return null;
  const [target, label] = Object.entries(pageChoices({ url, inputs: { [key]: inputs[key] } }))[0];
  const shownTitle = String(title ?? "").toLowerCase();
  const wanted = String(inputs[key]).trim().toLowerCase();
  const onScreen = target === `page_${new URL(url).searchParams.get("page")}` || shownTitle === wanted || shownTitle.startsWith(`${wanted} (`);
  return onScreen ? null : { target, label };
}

/** The address of a page in the environment and company of `url`. */
export function pageUrl(url, choice) {
  const [kind, id] = choice.split("_");
  const current = new URL(url);
  const target = new URL(current.pathname, current.origin);
  for (const key of ["company", "tenant", "aid"]) {
    if (current.searchParams.has(key)) target.searchParams.set(key, current.searchParams.get(key));
  }
  target.searchParams.set("page", id);
  if (kind === "new") target.searchParams.set("mode", "Create");
  return target.href.replaceAll("+", "%20");
}

const MUST_BE = "(?:must|should|needs? to|has to|have to) be ";
const asks = (...forms) => new RegExp(`\\b(?:${forms.join("|")})(?![\\p{L}\\p{N}_])`, "iu");

const GUARDED = Object.freeze([
  { action: /^(post(?! code\b)|registra)(\b|\.)/i, asked: asks("post(?:s|ing)?", `${MUST_BE}posted`, "registra(?:re|l[oaie]|rl[oaie])?") },
  { action: /^(release|rilascia)\b/i, asked: asks("releas(?:e|es|ing)", `${MUST_BE}released`, "rilascia(?:re|l[oaie]|rl[oaie])?") },
  { action: /^(delete|elimina|cancella)\b/i, asked: asks("(?:delet|remov)(?:e|es|ing)", `${MUST_BE}(?:deleted|removed)`, "(?:elimina|cancella)(?:re|l[oaie]|rl[oaie])?") },
  { action: /^(send|email|e-mail|invia)\b/i, asked: asks("send(?:s|ing)?", `${MUST_BE}(?:sent|e-?mailed)`, "e-?mail (?:it|them|this|the (?:order|invoice|quote|document|credit memo|statement|reminder))", "invia(?:re|l[oaie]|rl[oaie])?") },
  { action: /^(print|stampa)\b/i, asked: asks("print(?:s|ing)?", `${MUST_BE}printed`, "stampa(?:re|l[oaie]|rl[oaie])?") },
]);

const NOT_WANTED = /\b(?:do not|don['’]?t|does not|must not|should not|cannot|can['’]?t|never|without|avoid|not|nor|neither|no(?!\.)|non|senza|nessun[oa]?|né)(?![\p{L}\p{N}_])[^.;]*?(?=$|[.;]|\b(?:but|then|ma|poi)\b)/giu;
const FIELD_WORDS = /\bpost(?:al)?[ _-]?(?:codes?|office|box)\b|\bposting[ _-](?!the\b|it\b|this\b|that\b|them\b|an?\b|sales\b|purchase\b)\w+|\b(?:release|delete|print|send)[ _-](?:date|status|code|type|no|number|statements?)\b/giu;

/** True for a button that posts, releases, deletes, sends or prints when the goal never asks for it. */
export function needsExplicitGoal(el, goal) {
  if (/^(textbox|select|checkbox|radio|file)$/.test(el.role)) return false;
  const requests = goal.replace(NOT_WANTED, " ").replace(FIELD_WORDS, " ");
  return GUARDED.some(({ action, asked }) => action.test(el.name ?? "") && !asked.test(requests));
}

const CLIPBOARD_AND_COPILOT = /^(auto ?paste|paste\b|incolla|keep (all|the suggestion)|discard the suggestion|suggest a value|show details about the suggestion|open a summary of copilot|here.s what copilot|clipboard)/i;

/**
 * True for the buttons that paste the user's clipboard or accept Copilot guesses. A run only uses the
 * values the caller gave, so Jev does not see them unless the goal asks for them.
 */
export const invitesForeignValues = (el, goal) =>
  !/^(textbox|select|checkbox|radio|file)$/.test(el.role) && CLIPBOARD_AND_COPILOT.test(el.name ?? "") && !/copilot|paste|clipboard|suggestion/i.test(goal);

const plain = (text) => String(text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** True when an input is named after a field: "phone_no" and "Phone No.". */
export const namesField = (inputKey, el) => plain(inputKey) !== "" && plain(inputKey) === plain(el.column || el.name);

/** The inputs whose own field is on the page and already holds their value. */
export const inputsOnPage = (elements, inputs) =>
  Object.keys(inputs).filter((key) => elements.some((el) => el.editable && namesField(key, el) && String(el.value ?? "").trim() === String(inputs[key]).trim()));

/**
 * The inputs that may go into a field, in Jev's order. An input named after a field goes only there,
 * and that field takes nothing else unless the page refused it.
 */
export function inputsForField({ el, fields, inputKeys, refused = () => false }) {
  const own = inputKeys.filter((key) => namesField(key, el) && !refused(key));
  if (own.length) return own;
  return inputKeys.filter((key) => !fields.some((field) => namesField(key, field)));
}

/** True for the button that starts a new record. */
export const startsNewRecord = (el) => !/^(textbox|select|checkbox|radio|file)$/.test(el.role) && /^(new|nuov[oa])$|^create a new\b|^crea (un |una |un')nuov/i.test(el.name ?? "");

export const RULES = Object.freeze([
  "This is Business Central. To reach another page use `open_page`; do not look for it in menus.",
  "A document or card saves itself: every value is saved as soon as it is typed. There is no Save button.",
  "Each row of a grid is one line. Its cells are listed with their column and row, also when the column is scrolled out of view. To add a line, type into the cells of the first blank row. Set the number (No.) of a line before its quantity. Numbers go in the No. cell, never in Type.",
  "A card has sections. When a field that `inputs` has a value for is not listed, its section is closed or shortened: click the section name or its Show more.",
  "Never post, release, send, print or delete unless `goal` asks for exactly that.",
]);
