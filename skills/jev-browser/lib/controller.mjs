// The code controller. Jev supplies local judgments; this loop supplies memory,
// budgets, sequencing, loop detection and termination (NanoJev's "code planning").
import path from "node:path";
import { buildFieldValueQuestions, buildSelectOptionQuestions, buildStepQuestions, interpretAnswers } from "./questions.mjs";
import { inputsForField, inputsOnPage, invitesForeignValues, namesField, needsExplicitGoal, namedPage, pageUrl, startsNewRecord } from "./business-central.mjs";
import { elementFingerprint, describeElement, describeError, keywordsFor, observationHash, summarizeObservation } from "./observe.mjs";
import { JsonlWriter, ensureDir, extractQuoted, nowIso, redact, runId as makeRunId, secretForms, sleep, truncate, writeJson } from "./util.mjs";

export const STATUS = Object.freeze({
  success: "success", // goal_done above threshold
  needs_user: "needs_user", // blocker detected; hand the browser to the user
  stuck: "stuck", // repeated no-effect actions, loop, or model chose stop
  max_steps: "max_steps",
  budget_exhausted: "budget_exhausted",
  timeout: "timeout",
  needs_claude: "needs_claude", // action confidence below thresholds.escalateBelow: the caller (an LLM) decides the next step
  aborted: "aborted", // the lease on the tab ended: Stop pressed, someone else used the tab, or the tab closed
  error: "error",
});

/** Steps Jev gets to correct a value the page refused before the run goes back to the caller. */
const ERROR_STEPS = 3;

/** Goal probability that is enough when Jev stops and code has seen every input in its own field. */
const GOAL_DONE_WITH_INPUTS = 0.5;

/**
 * Driver contract implemented by each backend (all methods async):
 *   start({url}) -> void            observe() -> observation
 *   click(id) / type(id, text, {submit}) / select(id, value) / scroll(dir) / back() / navigate(url) / wait(ms)
 *   settle() -> void                screenshot(file) -> file | null
 *   handOff?() -> object|void       finish({success, keep}) -> void
 *   hover?(id) / pressKey?(key) / upload?(id, path) / drag?(id, targetId), announced in `capabilities`
 *   tellMe?(text), announced as `capabilities.pages`: opens Business Central pages by number or name
 *   historyLength?() -> number      describe() -> {backend, ...ids for resume}
 */
export async function runGoal({ driver, client: judge, config, goal, startUrl, inputs = {}, secrets = {}, files = {}, log: write = () => {}, onStep, screenshotPath, stepScreenshotsDir, runId = makeRunId(), thresholds = null }) {
  const startedAt = Date.now();
  const thr = config.thresholds;
  const allInputs = { ...inputs, ...secrets };
  for (const [i, quoted] of extractQuoted(goal).entries()) {
    const key = `quoted_${i + 1}`;
    if (!(key in allInputs) && !Object.values(allInputs).includes(quoted)) allInputs[key] = quoted;
  }
  const secretKeys = Object.keys(secrets);
  const secretValues = Object.values(secrets).map(String);
  const log = (message) => write(redact(message, secretValues));
  const client = {
    get totals() {
      return judge.totals;
    },
    systemOne: (request) => judge.systemOne(redact(request, secretValues)),
  };

  const journalDir = config.keepJournal ? path.join(config.journalDir, runId) : null;
  const journal = journalDir ? new JsonlWriter(path.join(journalDir, "steps.jsonl")) : null;
  if (journalDir) await ensureDir(journalDir);

  // blocked: (state, action) pairs that produced no change or an error.
  // tried:   (state, action) pairs already executed once; untried edges are preferred (edge memory).
  const memory = { blocked: new Set(), tried: new Set(), visits: new Map(), hashes: new Map(), history: [], noChangeStreak: 0, rejected: new Map(), errorSteps: 0, recordStarted: false, namedOpened: false };
  const result = { runId, status: STATUS.error, goal, backend: driver.name, steps: 0, startedAt: nowIso(), journalDir, ...(thresholds ? { thresholds } : {}) };
  // The bar this run is using is decided from the endpoint, so write it down before the first step:
  // a run that dies later must still say which profile it ran under.
  if (journalDir) await writeJson(path.join(journalDir, "run.json"), redact({ ...result, status: "running" }, secretValues));
  let obs = null;
  let previous = null;
  let lastAction = null;
  let lastActionKey = null;

  const stateKey = (o) => observationHash(o);
  const keywords = keywordsFor(goal, allInputs, secretKeys);
  let elementOffset = 0;
  const observe = async () => {
    const seen = sanitizeObservation(await driver.observe({ keywords, ...(elementOffset ? { offset: elementOffset } : {}) }), secretValues);
    return seen.app || seen.guarded ? { ...seen, elements: seen.elements.filter((el) => !invitesForeignValues(el, goal)) } : seen;
  };
  const fileNames = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, path.basename(file)]));
  if (stepScreenshotsDir) await ensureDir(stepScreenshotsDir);
  const snap = async (name) => {
    if (!stepScreenshotsDir) return null;
    try {
      return await driver.screenshot(path.join(stepScreenshotsDir, `${name}.png`));
    } catch (error) {
      log(`step screenshot failed: ${error.message}`);
      return null;
    }
  };
  /** Errors on the page that a value typed in this run caused. */
  const standingErrors = (o) => (o?.errors ?? []).filter((e) => [...memory.rejected.values()].some((r) => r.message === e.message));
  let handedOff = false;
  /** Screenshot (while the browser is still open), close the browser, then assemble the result. */
  const conclude = async (status, extra = {}, { success = false, keep } = {}) => {
    await snap("final");
    if (screenshotPath && obs) {
      try {
        result.screenshot = await driver.screenshot(screenshotPath);
      } catch (error) {
        result.screenshotError = error.message;
      }
    }
    if (!handedOff) {
      try {
        await driver.finish({ success, ...(keep !== undefined ? { keep } : {}) });
      } catch (error) {
        result.finishError = error.message;
      }
    }
    Object.assign(result, extra, {
      status,
      steps: memory.history.length,
      finalUrl: redact(obs?.url ?? null, secretValues),
      finalTitle: obs?.title ?? null,
      finalTextExcerpt: obs ? summarizeObservation(obs, 300).text_excerpt : null,
      usage: { ...client.totals, costUsd: Number(client.totals.costUsd.toFixed(6)) },
      elapsedMs: Date.now() - startedAt,
      finishedAt: nowIso(),
      ...(obs?.errors?.length ? { pageErrors: obs.errors.map(describeError) } : {}),
      ...(memory.rejected.size ? { rejectedValues: [...memory.rejected.values()].map((r) => r.text) } : {}),
      resume: driver.describe?.() ?? null,
    });
    if (journalDir) await writeJson(path.join(journalDir, "run.json"), redact(result, secretValues));
    await journal?.flush();
    return result;
  };

  try {
    await driver.start({ url: startUrl });
    obs = await observe();
    log(`observed ${obs.url} (${obs.elements.length} elements)`);

    for (let step = 1; step <= config.maxSteps; step += 1) {
      if (Date.now() - startedAt > config.maxMs) return await conclude(STATUS.timeout, { reason: `exceeded maxMs=${config.maxMs}` });
      if (client.totals.costUsd >= config.budgetUsd) return await conclude(STATUS.budget_exhausted, { reason: `spent ${client.totals.costUsd.toFixed(4)} USD ≥ budgetUsd=${config.budgetUsd}` });

      const hash = stateKey(obs);
      memory.hashes.set(hash, (memory.hashes.get(hash) ?? 0) + 1);
      memory.visits.set(obs.url, (memory.visits.get(obs.url) ?? 0) + 1);
      if (memory.hashes.get(hash) > 4) return await conclude(STATUS.stuck, { reason: "the same page state was seen more than four times" });

      const stepShot = await snap(`step-${String(step).padStart(2, "0")}`);
      const { state, questions, meta } = buildStepQuestions({
        obs,
        goal,
        inputs: allInputs,
        secretKeys,
        previous,
        lastAction,
        historyLength: (await driver.historyLength?.()) ?? memory.history.length + 1,
        stepsTaken: memory.history.length,
        visitedUrls: memory.history.map((h) => h.url),
        recentActions: memory.history.map((h) => `${h.action}${h.error ? ` (failed: ${truncate(h.error, 120)})` : h.changed ? "" : " (no change)"}${h.outcome ? ` → ${h.outcome}` : ""}`),
        rejectedValues: [...memory.rejected.values()].map((r) => r.text),
        capabilities: driver.capabilities ?? {},
        files: fileNames,
      });
      const judged = await client.systemOne({ state, questions });
      const decision = interpretAnswers(judged.answers, meta);
      const stepRow = {
        step,
        ts: nowIso(),
        url: obs.url,
        title: obs.title,
        stateHash: hash,
        elementCount: obs.elements.length,
        questionCount: meta.questionCount,
        answers: compactAnswers(judged.answers),
        goalDone: decision.goalDone,
        blocker: decision.blocker.top,
        usage: judged.usage,
        costUsd: judged.costUsd,
        ms: judged.ms,
        cacheHit: judged.cacheHit,
        targets: describeTargets(judged.answers, obs), // id → description for the top candidates, for humans reading the journal
        ...(stepShot ? { screenshot: stepShot } : {}),
      };
      log(`step ${step}: goal_done=${decision.goalDone.toFixed(2)} blocker=${decision.blocker.top}(${decision.blocker.p.toFixed(2)}) action=${decision.actions[0]?.[0]}(${(decision.actions[0]?.[1] ?? 0).toFixed(2)}) cost=$${client.totals.costUsd.toFixed(4)}`);

      const standing = standingErrors(obs);
      memory.errorSteps = standing.length ? memory.errorSteps + 1 : 0;
      if (memory.errorSteps > ERROR_STEPS) {
        await journal?.append(redact({ ...stepRow, outcome: "needs_claude" }, secretValues));
        return await conclude(STATUS.needs_claude, { reason: refusedReason(standing), suggestions: escalationHints(decision, obs) }, { keep: true });
      }
      const named = obs.app && driver.capabilities?.pages && !memory.namedOpened && !obs.dialog ? namedPage({ url: obs.url, title: obs.title, inputs: allInputs, secretKeys }) : null;
      if (decision.goalDone >= thr.goalDone && !standing.length && !named) {
        await journal?.append(redact({ ...stepRow, outcome: "success" }, secretValues));
        memory.history.push({ step, url: obs.url, action: "none (goal done)", key: null, changed: false });
        return await conclude(STATUS.success, { goalDoneProbability: decision.goalDone }, { success: true });
      }
      if (decision.blocker.top !== "none" && decision.blocker.p >= thr.blocker) {
        await journal?.append(redact({ ...stepRow, outcome: "needs_user" }, secretValues));
        const handOff = (await driver.handOff?.()) ?? null;
        handedOff = Boolean(driver.handOff);
        return await conclude(STATUS.needs_user, { blocker: decision.blocker.top, blockerProbability: decision.blocker.p, handOff, reason: `blocker "${decision.blocker.top}" detected; the user must intervene in the browser` });
      }

      if (thr.escalateBelow > 0 && decision.actionConfidence !== null && decision.actionConfidence < thr.escalateBelow) {
        await journal?.append(redact({ ...stepRow, outcome: "needs_claude" }, secretValues));
        return await conclude(
          STATUS.needs_claude,
          {
            actionConfidence: decision.actionConfidence,
            reason: `Jev is unsure what to do next (action confidence ${decision.actionConfidence.toFixed(2)} < escalateBelow ${thr.escalateBelow}); the page is left as it is for the caller to decide`,
            suggestions: escalationHints(decision, obs),
          },
          { keep: true },
        );
      }

      const choosing = { decision, obs, meta, blocked: memory.blocked, tried: memory.tried, hash, allInputs, secretKeys, thr, goal, recordStarted: memory.recordStarted, never: new Set(memory.rejected.keys()) };
      let chosen = named ? openPageAction(named.target, named.label) : chooseAction(choosing);
      if (named) memory.namedOpened = true;
      const unfit = new Set();
      while (chosen?.kind === "type" && chosen.rivals?.length > 1) {
        const element = obs.elements.find((el) => el.id === chosen.id);
        const question = buildFieldValueQuestions({ obs, element, goal, inputs: allInputs, inputKeys: chosen.rivals, secretKeys });
        const fitting = (await client.systemOne(question)).answers.type_value.top;
        if (fitting && fitting !== "none") {
          chosen = typeAction(element, fitting, chosen.submit);
          break;
        }
        log(`  no input belongs in ${describeElement(element)}`);
        unfit.add(chosen.id);
        chosen = chooseAction({ ...choosing, unfit });
      }
      if (chosen?.kind === "stop" && !obs.app && !standing.length && decision.goalDone >= thr.goalDoneFinal && decision.goalDone < thr.goalDone) {
        // "Probably done" is not "done": before accepting a stop at 70–85 %, spend one more step on an untried action if any.
        const alternative = chooseAction({ ...choosing, excludeStop: true });
        if (alternative && !memory.tried.has(`${hash}|${alternative.key}`)) {
          log(`  stop deferred (goal_done=${decision.goalDone.toFixed(2)} < ${thr.goalDone}); trying ${alternative.label} first`);
          chosen = alternative;
        }
      }
      if (!chosen || chosen.kind === "stop") {
        await journal?.append(redact({ ...stepRow, outcome: "stop", chosen }, secretValues));
        if (standing.length) return await conclude(STATUS.needs_claude, { goalDoneProbability: decision.goalDone, reason: refusedReason(standing), suggestions: escalationHints(decision, obs) }, { keep: true });
        const allPlaced = obs.app && Object.keys(allInputs).length > 0 && inputsOnPage(obs.elements, allInputs).length === Object.keys(allInputs).length;
        if (allPlaced && chosen && decision.goalDone >= GOAL_DONE_WITH_INPUTS) {
          return await conclude(STATUS.success, { goalDoneProbability: decision.goalDone, reason: "model chose stop and every input is in its own field" }, { success: true });
        }
        if (decision.goalDone >= thr.goalDoneFinal) {
          return await conclude(STATUS.success, { goalDoneProbability: decision.goalDone, reason: "model chose stop with the goal likely done" }, { success: true });
        }
        return await conclude(STATUS.stuck, { goalDoneProbability: decision.goalDone, reason: `${chosen ? "model judged that no listed action can make progress" : "every candidate action is blocked by memory"}${obs.canvas ? "; most of this page is drawn on a canvas, which Jev cannot read: continue with screenshots" : ""}` });
      }

      // Execute the chosen action.
      let actionError = null;
      try {
        await executeAction({ driver, chosen, obs, allInputs, client, goal, secretKeys, files, log });
        if (chosen.kind === "go_back") {
          const probe = await driver.observe({ keywords });
          if (!probe.url || /^about:blank$/.test(probe.url)) {
            const previous = [...memory.history].reverse().find((h) => h.url && h.url !== obs.url && !/^about:blank$/.test(h.url))?.url;
            if (previous) await driver.navigate(previous);
            else throw new Error("no previous page in history");
          }
        }
      } catch (error) {
        actionError = error.message;
        log(`action failed: ${actionError}`);
      }
      elementOffset = chosen.kind === "show_more_elements" ? elementOffset + obs.elements.length : 0;
      await driver.settle();
      const nextObs = await observe();
      const changed = stateKey(nextObs) !== hash;
      memory.tried.add(`${hash}|${chosen.key}`);
      if (!changed) {
        // No effect (or the action failed outright): never repeat this edge from this state.
        memory.blocked.add(`${hash}|${chosen.key}`);
        memory.noChangeStreak += 1;
      } else {
        // The page changed, so the action worked even if the backend reported a verification error
        // (e.g. a fill whose field disappeared because Enter navigated immediately).
        memory.noChangeStreak = 0;
      }
      lastAction = chosen.label;
      lastActionKey = chosen.key;
      const pressed = chosen.kind === "click" && obs.app ? obs.elements.find((el) => el.id === chosen.id) : null;
      if (!actionError && (chosen.key.startsWith("open:new_") || (pressed && startsNewRecord(pressed)))) memory.recordStarted = true;
      const refusal = chosen.kind === "type" ? refusalOf(chosen, obs, nextObs) : null;
      if (refusal) {
        const shownValue = secretKeys.includes(chosen.inputKey) ? "" : ` ("${truncate(String(allInputs[chosen.inputKey]), 60)}")`;
        memory.rejected.set(chosen.key, { message: refusal.message, text: `inputs.${chosen.inputKey}${shownValue} in ${describeError(refusal)}` });
        memory.errorSteps = 0;
        log(`  the page refused the value: ${describeError(refusal)}`);
      }
      const outcome = refusal ? `refused: ${refusal.message}` : nextObs.dialog && nextObs.dialog !== obs.dialog ? `dialog: ${truncate(nextObs.dialog, 160)}` : null;
      memory.history.push({ step, url: obs.url, action: chosen.label, key: chosen.key, changed, error: actionError, outcome });
      await journal?.append(redact({ ...stepRow, chosen: { kind: chosen.kind, label: chosen.label, key: chosen.key }, changed, actionError, outcome, nextUrl: nextObs.url }, secretValues));
      onStep?.({ step, chosen, changed, obs: nextObs, decision });
      log(`  → ${chosen.label}${changed ? "" : " (no change)"}${actionError ? ` [error: ${actionError}]` : ""}`);

      if (memory.noChangeStreak >= thr.noChangeLimit) {
        obs = nextObs;
        return await conclude(STATUS.stuck, { reason: `${memory.noChangeStreak} consecutive actions produced no change` });
      }
      previous = obs;
      obs = nextObs;
    }

    // Out of steps: one last verification so a goal completed by the final action still counts.
    const { state, questions } = buildStepQuestions({ obs, goal, inputs: allInputs, secretKeys, previous, lastAction, stepsTaken: memory.history.length });
    const finalJudged = await client.systemOne({ state, questions: { goal_done: questions.goal_done } });
    const p = finalJudged.answers.goal_done.noul;
    await journal?.append(redact({ step: config.maxSteps + 1, ts: nowIso(), url: obs.url, finalCheck: true, goalDone: p }, secretValues));
    if (p >= thr.goalDoneFinal && !standingErrors(obs).length) {
      return await conclude(STATUS.success, { goalDoneProbability: p, reason: "goal verified on the final check" }, { success: true });
    }
    return await conclude(STATUS.max_steps, { goalDoneProbability: p, reason: `reached maxSteps=${config.maxSteps}` });
  } catch (error) {
    if (error.code === "EJEV_ABORTED") {
      log(error.message);
      return await conclude(STATUS.aborted, { reason: error.reason ?? error.message });
    }
    log(`error: ${error.message}`);
    return await conclude(STATUS.error, { error: redact(error.message, secretValues), errorCode: error.code ?? null });
  }
}

/** Parts of an observation that drive the browser and so must stay exactly as the page gave them. */
const VERBATIM = new Set(["id", "url", "origin", "frameOrigin"]);

/** Shortest start of a cut-off secret ("hunt…") that is still hidden. */
const MIN_SECRET_PREFIX = 4;

/** Never let a secret that was typed into the page travel back to the model or the journal. */
export function sanitizeObservation(obs, secretValues = []) {
  const values = secretForms(secretValues.filter((v) => typeof v === "string" && v.length >= 3));
  if (values.length === 0) return obs;
  const hide = (text, secret) => {
    let shown = text.split(secret).join("[secret]");
    for (let length = secret.length - 1; length >= MIN_SECRET_PREFIX && shown.includes("…"); length -= 1) shown = shown.split(`${secret.slice(0, length)}…`).join("[secret]…");
    return shown;
  };
  const scrub = (part) => {
    if (typeof part === "string") return values.reduce(hide, part);
    if (Array.isArray(part)) return part.map(scrub);
    if (!part || typeof part !== "object") return part;
    return Object.fromEntries(
      Object.entries(part).map(([key, value]) => {
        if (VERBATIM.has(key)) return [key, value];
        if (key === "options" && Array.isArray(value)) return [key, value.map((option) => ({ ...scrub(option), value: option.value }))];
        return [key, scrub(value)];
      }),
    );
  };
  return scrub(obs);
}

function openPageAction(target, label) {
  return { kind: "open_page", target, search: target.startsWith("search_") ? target.slice("search_".length) : null, key: `open:${target}`, label: `opened ${label}` };
}

function typeAction(el, inputKey, submit, rivals = null) {
  return { kind: "type", id: el.id, inputKey, submit, rivals, key: `type:${elementFingerprint(el)}:${inputKey}`, label: `typed inputs.${inputKey} into ${describeElement(el)}${submit ? " and pressed Enter" : ""}` };
}

/** The error that typing `chosen` caused: on the same field, or else one that was not there before. */
export function refusalOf(chosen, before, after) {
  const el = before.elements.find((e) => e.id === chosen.id);
  const errors = after.errors ?? [];
  const known = new Set((before.errors ?? []).map(describeError));
  return errors.find((e) => e.field && e.field === (el?.column || el?.name) && (e.row ?? 0) === (el?.row ?? 0)) ?? errors.find((e) => !known.has(describeError(e))) ?? null;
}

const refusedReason = (errors) => `the page refused a value and no other input fits: ${errors.map(describeError).join("; ")}`;

/**
 * Pick the first candidate action in model preference order that memory has not blocked,
 * preferring edges never tried from this state (so A→B→back→A does not repeat A→B forever).
 */
export function chooseAction({ decision, obs, meta, blocked, tried = new Set(), hash, allInputs, secretKeys = [], thr, goal = "", recordStarted = false, never = new Set(), unfit = new Set(), excludeStop = false }) {
  const byId = new Map(obs.elements.map((el) => [el.id, el]));
  const candidates = [];
  const push = (c) => candidates.push(c);

  // Strong regression signal: prefer going back before anything else.
  if (decision.progress && !obs.app && !obs.dialog && !obs.errors?.length && meta.allowedActions.includes("go_back")) {
    const regressed = decision.progress.probabilities?.["0"] ?? 0;
    if (regressed >= thr.regressed) push({ kind: "go_back", key: "go_back", label: "went back (progress regressed)" });
  }

  for (const [action] of decision.actions) {
    switch (action) {
      case "click": {
        if (decision.clickTargets.length === 0) break;
        const best = decision.clickTargets[0][1];
        if (decision.clickNone > best) break; // the model prefers "none": clicking is not viable now
        for (const [id] of decision.clickTargets) {
          const el = byId.get(id);
          if (!el || ((obs.app || obs.guarded) && needsExplicitGoal(el, goal)) || (obs.app && recordStarted && startsNewRecord(el))) continue;
          push({ kind: "click", id, key: `click:${elementFingerprint(el)}`, label: `clicked ${describeElement(el)}` });
        }
        break;
      }
      case "type": {
        if (decision.typeTargets.length === 0 || decision.typeValues.length === 0) break;
        if (decision.typeNone > decision.typeTargets[0][1]) break;
        const ranked = decision.typeValues.map(([key]) => key).filter((key) => key in allInputs);
        const fields = obs.elements.filter((el) => el.editable);
        for (const [id] of decision.typeTargets) {
          const el = byId.get(id);
          if (!el || unfit.has(id)) continue;
          const refused = (key) => never.has(`type:${elementFingerprint(el)}:${key}`);
          const allowed = el.frameOrigin ? ranked.filter((key) => !secretKeys.includes(key)) : ranked;
          const fitting = obs.app ? inputsForField({ el, fields, inputKeys: allowed, refused }) : allowed;
          const certain = obs.app && fitting.some((key) => namesField(key, el));
          if (!certain && decision.typeValueNone > decision.typeValues[0][1]) continue;
          const rivals = obs.app && !certain ? fitting.filter((key) => !refused(key) && String(el.value ?? "") !== String(allInputs[key])) : null;
          for (const inputKey of fitting) {
            if (el.value && String(el.value) === String(allInputs[inputKey])) continue; // already filled
            const submit = decision.submitAfterType >= 0.5 && !el.commits;
            push(typeAction(el, inputKey, submit, rivals));
          }
        }
        break;
      }
      case "select": {
        if (decision.selectTargets.length === 0 || decision.selectNone > decision.selectTargets[0][1]) break;
        for (const [id] of decision.selectTargets) {
          const el = byId.get(id);
          if (el) push({ kind: "select", id, key: `select:${elementFingerprint(el)}`, label: `changed ${describeElement(el)}` });
        }
        break;
      }
      case "navigate": {
        const keys = decision.navigateTargets.length ? decision.navigateTargets.map(([k]) => k) : meta.urlInputKeys;
        for (const key of keys) push({ kind: "navigate", url: String(allInputs[key]), key: `navigate:${key}`, label: `navigated to inputs.${key}` });
        break;
      }
      case "scroll_down":
      case "scroll_up":
        push({ kind: action, key: action, label: action === "scroll_down" ? "scrolled down" : "scrolled up" });
        break;
      case "open_page":
        for (const [target] of decision.pageTargets ?? []) {
          if (recordStarted && target.startsWith("new_")) continue;
          push(openPageAction(target, meta.pages?.[target] ?? target));
        }
        break;
      case "hover":
        for (const [id] of decision.hoverTargets ?? []) {
          const el = byId.get(id);
          if (el) push({ kind: "hover", id, key: `hover:${elementFingerprint(el)}`, label: `hovered ${describeElement(el)}` });
        }
        break;
      case "press_key":
        for (const [name] of decision.keys ?? []) push({ kind: "press_key", name, key: `press:${name}`, label: `pressed ${name}` });
        break;
      case "upload":
        for (const [id] of decision.uploadTargets ?? []) {
          const el = byId.get(id);
          for (const [fileKey] of decision.uploadFiles ?? []) {
            if (el && !el.frameOrigin) push({ kind: "upload", id, fileKey, key: `upload:${elementFingerprint(el)}:${fileKey}`, label: `attached files.${fileKey} to ${describeElement(el)}` });
          }
        }
        break;
      case "drag":
        for (const [id] of (decision.dragSources ?? []).slice(0, 2)) {
          for (const [targetId] of (decision.dragTargets ?? []).slice(0, 2)) {
            const from = byId.get(id);
            const to = byId.get(targetId);
            if (from && to && id !== targetId) push({ kind: "drag", id, targetId, key: `drag:${elementFingerprint(from)}:${elementFingerprint(to)}`, label: `dragged ${describeElement(from)} onto ${describeElement(to)}` });
          }
        }
        break;
      case "show_more_elements":
        push({ kind: "show_more_elements", key: "show_more_elements", label: "listed more elements of the page" });
        break;
      case "go_back":
        if (obs.app && recordStarted) break;
        push({ kind: "go_back", key: "go_back", label: "went back" });
        break;
      case "wait":
        push({ kind: "wait", key: "wait", label: "waited for the page" });
        break;
      case "stop":
        push({ kind: "stop", key: "stop", label: "stopped" });
        break;
      default:
        break;
    }
  }
  const open = candidates.filter((c) => !never.has(c.key) && !blocked.has(`${hash}|${c.key}`) && !(excludeStop && c.kind === "stop"));
  // A top-ranked stop is the model saying "done or nothing helps": let the controller judge it now.
  if (!excludeStop && open[0]?.kind === "stop" && (obs.app || decision.actions[0]?.[0] === "stop")) return open[0];
  return open.find((c) => !tried.has(`${hash}|${c.key}`) && c.kind !== "stop") ?? open[0] ?? null;
}

async function executeAction({ driver, chosen, obs, allInputs, client, goal, secretKeys, files = {}, log }) {
  switch (chosen.kind) {
    case "click":
      return driver.click(chosen.id, { label: chosen.label });
    case "type":
      return driver.type(chosen.id, String(allInputs[chosen.inputKey]), { submit: chosen.submit });
    case "select": {
      const element = obs.elements.find((el) => el.id === chosen.id);
      const { state, questions, optionValues } = buildSelectOptionQuestions({ obs, element, goal, inputs: allInputs, secretKeys });
      const judged = await client.systemOne({ state, questions });
      const top = judged.answers.option.top;
      if (!top || top === "none") throw new Error("no dropdown option fits the goal");
      const value = optionValues[Number(top.slice(3))];
      log(`  select option ${top} (${value})`);
      return driver.select(chosen.id, value);
    }
    case "navigate":
      return driver.navigate(chosen.url);
    case "scroll_down":
      return driver.scroll("down");
    case "scroll_up":
      return driver.scroll("up");
    case "open_page":
      return chosen.search ? driver.tellMe(String(allInputs[chosen.search])) : driver.navigate(pageUrl(obs.url, chosen.target));
    case "hover":
      return driver.hover(chosen.id);
    case "press_key":
      return driver.pressKey(chosen.name);
    case "upload":
      return driver.upload(chosen.id, files[chosen.fileKey]);
    case "drag":
      return driver.drag(chosen.id, chosen.targetId);
    case "go_back":
      return driver.back();
    case "wait":
      return driver.wait(1500);
    default:
      return sleep(0);
  }
}

/** What Jev was weighing when it escalated, so the caller can decide without re-reading the page. */
export function escalationHints(decision, obs) {
  const byId = new Map(obs.elements.map((el) => [el.id, el]));
  const round3 = (n) => Math.round(n * 1000) / 1000;
  const targets = (list) => list.slice(0, 3).map(([id, p]) => ({ id, p: round3(p), element: byId.has(id) ? describeElement(byId.get(id)) : null }));
  return {
    actions: decision.actions.slice(0, 4).map(([action, p]) => ({ action, p: round3(p) })),
    clickTargets: targets(decision.clickTargets),
    typeTargets: targets(decision.typeTargets),
    goalDone: round3(decision.goalDone),
  };
}

function describeTargets(answers, obs) {
  const byId = new Map(obs.elements.map((el) => [el.id, el]));
  const out = {};
  for (const id of ["click_target", "type_target", "select_target", "hover_target", "upload_target", "drag_source", "drag_target"]) {
    for (const [key] of (answers[id]?.ranked ?? []).slice(0, 3)) {
      const el = byId.get(key);
      if (el) out[key] = describeElement(el);
    }
  }
  return out;
}

function compactAnswers(answers) {
  return Object.fromEntries(
    Object.entries(answers).map(([id, a]) => {
      if (a.type === "noul") return [id, { noul: round(a.noul) }];
      const top3 = Object.fromEntries((a.ranked ?? []).slice(0, 3).map(([k, p]) => [k, round(p)]));
      return [id, { top: a.top, confidence: a.confidence === null ? null : round(a.confidence), top3, ...(a.type === "score" ? { score: round(a.score) } : {}) }];
    }),
  );
}

const round = (n) => (typeof n === "number" ? Math.round(n * 1000) / 1000 : n);
