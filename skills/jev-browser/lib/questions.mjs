// The per-step question set. Following NanoJev's split, the model only makes
// small local judgments (is the goal done? what kind of action? which element?);
// code owns memory, budgets, sequencing and termination.
//
// Questions are independent and evaluated in parallel on the same state, so the
// speculative ones (click_target when the action may not be a click, etc.) are
// asked up front and consumed only when relevant.
import { describeElement, pageStateForModel, summarizeObservation } from "./observe.mjs";
import { APP as BUSINESS_CENTRAL, RULES as BUSINESS_CENTRAL_RULES, inputsOnPage, pageChoices } from "./business-central.mjs";
import { looksLikeUrl, truncate } from "./util.mjs";

export const ACTION_DESCRIPTIONS = Object.freeze({
  click: {
    what: "Click one element listed in `page.elements` (a link, button, checkbox, radio, tab, menu item, or similar).",
    use_when: "The next step toward `goal` is to open, choose, submit, toggle, or confirm something that is listed.",
  },
  type: {
    what: "Type one of the provided `inputs` values into a text field listed in `page.elements`.",
    use_when: "A form field or search box must be filled before progress is possible, and a suitable value exists in `inputs`.",
  },
  select: {
    what: "Choose an option in a dropdown listed in `page.elements`.",
    use_when: "A dropdown must be set to a value implied by `goal` or `inputs`.",
  },
  scroll_down: {
    what: "Scroll down to reveal content that is not listed in `page.elements` and not in `page.visible_text`.",
    use_when: "Nothing listed can serve `goal` and more content probably exists further down. Never needed to reach an element that is already listed: clicking scrolls to it automatically.",
  },
  scroll_up: {
    what: "Scroll up to reveal content above the current position that is not listed.",
    use_when: "Nothing listed can serve `goal` and the needed content is probably above.",
  },
  go_back: {
    what: "Go back to the previous page in browser history.",
    use_when: "The current page is a wrong turn (irrelevant, an error, or a dead end) and the previous page offered a better path.",
  },
  navigate: {
    what: "Load a URL that is provided in `inputs` directly.",
    use_when: "`inputs` contains a URL that is the destination or a necessary starting point for `goal`.",
  },
  open_page: {
    what: "Open another page of Business Central directly, or a new empty document.",
    use_when: "`goal` needs a list, card or new document other than the one `page` shows. Never to leave a document that `goal` still has to fill in.",
  },
  hover: {
    what: "Move the mouse over one element listed in `page.elements` without clicking, to open a menu that appears on hover.",
    use_when: "The needed item is probably inside a menu that is closed, and clicking its parent would navigate away or do nothing.",
  },
  press_key: {
    what: "Press a single key (Enter, Tab, Escape or an arrow) in the focused element.",
    use_when: "A value was typed and must be confirmed, a suggestion list must be used, or an open popup must be closed.",
  },
  upload: {
    what: "Attach one of the provided `files` to a file upload or drop zone listed in `page.elements`.",
    use_when: "`goal` needs a file on this page and the upload does not show it as selected yet.",
  },
  drag: {
    what: "Drag one draggable element listed in `page.elements` and drop it on another one.",
    use_when: "`goal` asks to move, reorder or assign something that is listed as draggable.",
  },
  show_more_elements: {
    what: "List the next group of elements of this page: `page.omitted_elements` more exist but are not listed.",
    use_when: "The needed control is not in `page.elements` although this is the right page.",
  },
  wait: {
    what: "Do nothing for a moment because the page is still loading or a result is still pending.",
    use_when: "The visible text or a dialog indicates loading, processing, or a countdown.",
  },
  stop: {
    what: "Stop: no listed action can make progress toward `goal`.",
    use_when: "`goal` is already accomplished as shown by `page`, or it is impossible from here with the listed actions.",
  },
});

export const BLOCKERS = Object.freeze({
  none: "No obstacle: the page can be operated normally (a login form that can be filled with provided `inputs` is not an obstacle).",
  login_required: "The page requires signing in and `inputs` does not provide the credentials needed to sign in.",
  verification_challenge: "A CAPTCHA, one-time code, two-factor prompt, or similar human verification is shown.",
  consent_or_permission_dialog: "A modal dialog demanding consent, permissions, or a choice from the user blocks the content and nothing listed dismisses it.",
  error_page: "The page shows an error (not found, access denied, server error, network failure) instead of the expected content.",
  missing_information: "Progress requires information (an account, payment details, a value) that is neither on the page nor in `inputs`.",
});

export const KEY_DESCRIPTIONS = Object.freeze({
  Enter: "Confirm the focused field, submit, or activate the focused element.",
  Tab: "Leave the focused field so its value is accepted, and move to the next one.",
  Escape: "Close the open popup, menu or suggestion list.",
  ArrowDown: "Open or move down in the suggestion list of the focused field.",
});

export const PROGRESS_LEVELS = Object.freeze([
  "`page` moved away from `goal`: a wrong page, an error, or lost progress compared with `previous_page`.",
  "No meaningful change toward `goal` compared with `previous_page`.",
  "`page` is closer to `goal` than `previous_page` was.",
  "`page` now shows `goal` accomplished.",
]);

/** Model-facing view of inputs: secrets are hidden, keys stay visible. */
export function inputsForModel(inputs = {}, secretKeys = []) {
  const entries = Object.entries(inputs);
  if (entries.length === 0) return "none provided";
  return Object.fromEntries(
    entries.map(([key, value]) => [key, secretKeys.includes(key) ? "[secret value: hidden from the model, available to type]" : truncate(String(value), 200)]),
  );
}

/**
 * Build the state and question set for one controller step.
 * @returns {{ state: object, questions: object, meta: object }}
 */
export function buildStepQuestions({ obs, goal, inputs = {}, secretKeys = [], previous = null, lastAction = null, historyLength = 1, stepsTaken = 0, visitedUrls = [], recentActions = [], capabilities = {}, files = {}, rejectedValues = [] }) {
  const page = pageStateForModel(obs);
  const clickable = obs.elements.filter((el) => el.clickable);
  const editable = obs.elements.filter((el) => el.editable);
  const selects = obs.elements.filter((el) => el.selectable);
  const inputKeys = Object.keys(inputs);
  const urlInputKeys = inputKeys.filter((k) => !secretKeys.includes(k) && looksLikeUrl(String(inputs[k])));

  const allowedActions = ["click"];
  if (editable.length && inputKeys.length) allowedActions.push("type");
  if (selects.length) allowedActions.push("select");
  if (obs.scroll.max > 0 && !obs.scroll.atBottom) allowedActions.push("scroll_down");
  if (obs.scroll.max > 0 && !obs.scroll.atTop) allowedActions.push("scroll_up");
  if (historyLength > 1) allowedActions.push("go_back");
  if (urlInputKeys.length) allowedActions.push("navigate");
  const fileKeys = Object.keys(files);
  const hoverables = capabilities.hover ? obs.elements.filter((el) => el.hoverable) : [];
  const uploads = capabilities.upload && fileKeys.length ? obs.elements.filter((el) => el.role === "file" || el.droppable) : [];
  const draggables = capabilities.drag ? obs.elements.filter((el) => el.draggable) : [];
  const dropZones = obs.elements.filter((el) => el.droppable);
  const dropTargets = draggables.length ? (dropZones.length ? [...new Set([...dropZones, ...draggables])] : obs.elements) : [];
  const inBusinessCentral = obs.app === BUSINESS_CENTRAL;
  const pages = inBusinessCentral && capabilities.pages ? pageChoices({ url: obs.url, inputs, secretKeys }) : null;
  if (pages) allowedActions.push("open_page");
  if (hoverables.length) allowedActions.push("hover");
  if (capabilities.keys && (obs.dialog || obs.elements.some((el) => el.focused && el.editable))) allowedActions.push("press_key");
  if (uploads.length) allowedActions.push("upload");
  if (draggables.length && dropTargets.length > 1) allowedActions.push("drag");
  if (capabilities.moreElements && obs.omittedElements > 0) allowedActions.push("show_more_elements");
  allowedActions.push("wait", "stop");
  if (!clickable.length) allowedActions.splice(allowedActions.indexOf("click"), 1);

  const placed = inBusinessCentral ? inputsOnPage(obs.elements, inputs) : [];
  const state = {
    goal,
    inputs: inputsForModel(inputs, secretKeys),
    ...(placed.length ? { inputs_already_in_their_field: placed } : {}),
    ...(fileKeys.length ? { files } : {}),
    page,
    previous_page: previous ? summarizeObservation(previous, 600) : null,
    last_action: lastAction,
    history: { steps_taken: stepsTaken, recent_urls: visitedUrls.slice(-5), recent_actions: recentActions.slice(-12), ...(rejectedValues.length ? { rejected_values: rejectedValues.slice(-6) } : {}) },
  };

  const { error_page: errorPage, ...otherBlockers } = BLOCKERS;
  const workingPage = inBusinessCentral && editable.length > 0;

  const questions = {
    goal_done: {
      type: "noul",
      instructions: {
        question: "Is `goal` already fully accomplished according to what `page` shows right now?",
        rules: [
          "Judge only from `page` (its url, title, headings, visible_text, dialog and elements).",
          "A page that merely offers a way to accomplish `goal` does not count as accomplished.",
          "If `goal` asks to open or view something, it is accomplished when that thing is what `page` shows.",
          ...(placed.length ? ["`inputs_already_in_their_field` was checked by code: those fields hold exactly the right value."] : []),
          ...(obs.errors?.length ? ["`page.errors` lists values the page refused. They are not saved: `goal` is not accomplished while an error concerns it."] : []),
          "If `goal` asks to perform an action (submit, add, sign in, start), it is accomplished only when `page` shows the result or confirmation of that action.",
        ],
      },
      criteria: {
        true: "`page` shows the end result that `goal` asks for.",
        false: "At least one more action is needed, `page` shows something else, or it is unclear.",
      },
    },
    blocker: {
      type: "choice",
      instructions: {
        question: "Does `page` present an obstacle that an automated browser agent cannot resolve with the listed elements and `inputs`, stopping progress toward `goal`?",
        rules: ["Pick `none` unless the obstacle is clearly visible in `page`.", "Cookie banners or dialogs that have a listed button to dismiss them are not obstacles.", ...(rejectedValues.length ? ["A value refused earlier (`history.rejected_values`) is not an obstacle."] : [])],
      },
      criteria: workingPage ? otherBlockers : { ...otherBlockers, error_page: errorPage },
    },
    action: {
      type: "choice",
      instructions: {
        question: "Which single browser action should be performed next to make progress toward `goal` from the current `page`?",
        rules: [
          "Every element in `page.elements` can be clicked, filled or selected right now, even when its in_viewport is false (the browser scrolls to it). Scroll only when the needed element or text is not listed at all.",
          "Use `type` only when a value in `inputs` belongs in a listed text field.",
          "Use `stop` when `goal` is already accomplished or nothing listed can help.",
          "Consider `last_action` and `history`: do not repeat an action that produced no change.",
          ...(obs.errors?.length ? ["`page.errors` is not empty: deal with it before anything else. Type a different fitting value from `inputs` into the field it names, never one listed in `history.rejected_values`. If no other input fits that field, choose `stop`."] : []),
          ...(inBusinessCentral ? BUSINESS_CENTRAL_RULES : []),
        ],
      },
      criteria: Object.fromEntries(allowedActions.map((a) => [a, ACTION_DESCRIPTIONS[a]])),
    },
  };

  if (clickable.length) {
    questions.click_target = {
      type: "choice",
      instructions: {
        question: "If the next action is a click, which element in `page.elements` should be clicked to make progress toward `goal`?",
        rules: ["Choose `none` if no listed element helps.", "Each option id refers to `page.elements[].id`."],
      },
      criteria: { ...Object.fromEntries(clickable.map((el) => [el.id, describeElement(el)])), none: "No listed element should be clicked." },
    };
  }
  if (editable.length && inputKeys.length) {
    questions.type_target = {
      type: "choice",
      instructions: {
        question: "If the next action is typing, which text field in `page.elements` should receive a value from `inputs` to make progress toward `goal`?",
        rules: ["Prefer empty fields over fields that already contain the right value.", "Choose `none` if no listed field should be filled now."],
      },
      criteria: { ...Object.fromEntries(editable.map((el) => [el.id, describeElement(el)])), none: "No listed text field should be filled now." },
    };
    questions.type_value = {
      type: "choice",
      instructions: {
        question: "If the next action is typing, which entry of `inputs` belongs in the text field that should be filled next?",
        rules: ["Match the field's label, placeholder and type to the meaning of the input key.", "Choose `none` if no provided input belongs there."],
      },
      criteria: {
        ...Object.fromEntries(inputKeys.map((key) => [key, secretKeys.includes(key) ? `inputs.${key} (a secret value such as a password)` : `inputs.${key} = "${truncate(String(inputs[key]), 80)}"`])),
        none: "No provided input belongs in the field.",
      },
    };
    questions.submit_after_type = {
      type: "noul",
      instructions: {
        question: "After typing the value into the chosen text field, should the Enter key be pressed immediately to submit (as with a search box or a single-field form)?",
        rules: ["Answer no when other fields still need values or when a separate submit button must be clicked after all fields are filled."],
      },
      criteria: {
        true: "Pressing Enter right after typing is the natural way to submit this field (search boxes, single-field forms, the last field of a form).",
        false: "More fields must be filled first, or a separate button should be clicked, or Enter would do nothing useful.",
      },
    };
  }
  if (selects.length) {
    questions.select_target = {
      type: "choice",
      instructions: { question: "If the next action is choosing a dropdown option, which dropdown in `page.elements` should be changed to make progress toward `goal`?" },
      criteria: { ...Object.fromEntries(selects.map((el) => [el.id, describeElement(el)])), none: "No listed dropdown needs changing." },
    };
  }
  const elementChoice = (question, list, none) => ({
    type: "choice",
    instructions: { question },
    criteria: { ...Object.fromEntries(list.map((el) => [el.id, describeElement(el)])), none },
  });
  if (pages) {
    questions.page_target = {
      type: "choice",
      instructions: { question: "If the next action is opening another page of Business Central, which page does `goal` need?", rules: ["To create a document choose the new, empty one.", "Choose `none` if no option is the needed page."] },
      criteria: { ...pages, none: "None of these pages is needed." },
    };
  }
  if (hoverables.length) questions.hover_target = elementChoice("If the next action is hovering, which element in `page.elements` opens the menu that helps `goal`?", hoverables, "No listed element should be hovered.");
  if (uploads.length) {
    questions.upload_target = elementChoice("If the next action is attaching a file, which file upload or drop zone should receive it?", uploads, "No listed upload fits.");
    questions.upload_file = {
      type: "choice",
      instructions: { question: "If the next action is attaching a file, which entry of `files` should be attached?" },
      criteria: { ...Object.fromEntries(fileKeys.map((key) => [key, `files.${key} = "${files[key]}"`])), none: "No provided file belongs there." },
    };
  }
  if (allowedActions.includes("drag")) {
    questions.drag_source = elementChoice("If the next action is drag and drop, which element should be dragged?", draggables, "Nothing should be dragged.");
    questions.drag_target = elementChoice("If the next action is drag and drop, on which element should it be dropped?", dropTargets, "No listed element is the right place.");
  }
  if (allowedActions.includes("press_key")) {
    questions.key = { type: "choice", instructions: { question: "If the next action is pressing a key, which key should be pressed?" }, criteria: { ...KEY_DESCRIPTIONS } };
  }
  if (urlInputKeys.length > 1) {
    questions.navigate_target = {
      type: "choice",
      instructions: { question: "If the next action is loading a URL directly, which URL from `inputs` should be loaded?" },
      criteria: Object.fromEntries(urlInputKeys.map((key) => [key, `inputs.${key} = ${inputs[key]}`])),
    };
  }
  if (previous && lastAction) {
    questions.progress = {
      type: "score",
      instructions: { question: "Compared with `previous_page`, how did `last_action` change progress toward `goal`, judging by `page`?" },
      criteria: [...PROGRESS_LEVELS],
    };
  }

  return {
    state,
    questions,
    meta: {
      allowedActions,
      pages,
      clickableIds: clickable.map((el) => el.id),
      editableIds: editable.map((el) => el.id),
      selectIds: selects.map((el) => el.id),
      inputKeys,
      urlInputKeys,
      questionCount: Object.keys(questions).length,
      candidateCount: clickable.length + editable.length + selects.length,
    },
  };
}

/** Second, dependent request: which input belongs in the field that was chosen. */
export function buildFieldValueQuestions({ obs, element, goal, inputs, inputKeys, secretKeys = [] }) {
  const { visible_text: text, elements, ...page } = pageStateForModel(obs);
  return {
    state: {
      goal,
      inputs: inputsForModel(Object.fromEntries(inputKeys.map((key) => [key, inputs[key]])), secretKeys),
      page: { ...page, visible_text: truncate(text, 600), elements: elements.filter((el) => el.id === element.id) },
      field: describeElement(element),
    },
    questions: {
      type_value: {
        type: "choice",
        instructions: {
          question: "Which entry of `inputs` belongs in the text field `field`?",
          rules: ["Match the field's label, column, row and type to the meaning of the input key.", "Choose `none` if no provided input belongs there."],
        },
        criteria: { ...Object.fromEntries(inputKeys.map((key) => [key, secretKeys.includes(key) ? `inputs.${key} (a secret value)` : `inputs.${key} = "${truncate(String(inputs[key]), 80)}"`])), none: "No provided input belongs in this field." },
      },
    },
  };
}

/** Second, dependent request: which option of a chosen dropdown. */
export function buildSelectOptionQuestions({ obs, element, goal, inputs = {}, secretKeys = [] }) {
  const options = (element.options ?? []).filter((o) => o.value !== "" || o.label);
  const criteria = Object.fromEntries(options.map((o, i) => [`opt${i}`, o.label ? `${o.label}${o.value && o.value !== o.label ? ` (value: ${o.value})` : ""}` : o.value]));
  criteria.none = "No option fits `goal` and `inputs`.";
  return {
    state: { goal, inputs: inputsForModel(inputs, secretKeys), page: { url: obs.url, title: obs.title, visible_text: truncate(obs.text, 1500) }, dropdown: describeElement(element) },
    questions: {
      option: {
        type: "choice",
        instructions: { question: "Which option of `dropdown` should be selected to satisfy `goal` and `inputs`?" },
        criteria,
      },
    },
    optionValues: options.map((o) => o.value),
  };
}

/** Turn normalized answers into a decision structure the controller consumes. */
export function interpretAnswers(answers, meta) {
  const rankedWithoutNone = (id) => (answers[id]?.ranked ?? []).filter(([key]) => key !== "none");
  const noneP = (id) => answers[id]?.probabilities?.none ?? 0;
  const rankedAboveNone = (id) => rankedWithoutNone(id).filter(([, p]) => p > noneP(id));
  const blocker = answers.blocker;
  return {
    goalDone: answers.goal_done?.noul ?? 0,
    blocker: { top: blocker?.top ?? "none", p: blocker?.probabilities?.[blocker?.top] ?? 0, confidence: blocker?.confidence ?? null, probabilities: blocker?.probabilities ?? {} },
    actions: (answers.action?.ranked ?? []).filter(([key]) => meta.allowedActions.includes(key)),
    actionConfidence: answers.action?.confidence ?? null,
    clickTargets: rankedWithoutNone("click_target"),
    clickNone: noneP("click_target"),
    typeTargets: rankedWithoutNone("type_target"),
    typeNone: noneP("type_target"),
    typeValues: rankedWithoutNone("type_value"),
    typeValueNone: noneP("type_value"),
    submitAfterType: answers.submit_after_type?.noul ?? 0,
    selectTargets: rankedWithoutNone("select_target"),
    selectNone: noneP("select_target"),
    navigateTargets: answers.navigate_target?.ranked ?? [],
    pageTargets: rankedAboveNone("page_target"),
    hoverTargets: rankedAboveNone("hover_target"),
    uploadTargets: rankedAboveNone("upload_target"),
    uploadFiles: rankedAboveNone("upload_file"),
    dragSources: rankedAboveNone("drag_source"),
    dragTargets: rankedAboveNone("drag_target"),
    keys: answers.key?.ranked ?? [],
    progress: answers.progress ? { score: answers.progress.score, probabilities: answers.progress.probabilities, confidence: answers.progress.confidence } : null,
  };
}
