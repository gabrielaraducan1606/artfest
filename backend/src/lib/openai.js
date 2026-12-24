import OpenAI from "openai";
import { aiActorFromContext, currentAiContext } from "../services/ai/aiUsageContext.js";
import { aiUsageMonitor } from "../services/ai/aiUsageMonitor.js";

/*
 * Clientul OpenAI comun, cu monitorizare centrală (services/ai/aiUsageMonitor.js).
 *
 * Instrumentarea e TRANSPARENTĂ: aceleași argumente, același rezultat, aceeași eroare,
 * aceleași opțiuni (reîncercări, timeout) ca înainte. Se adaugă doar înregistrarea
 * funcționalității (din contextul serverului), a tokenilor și a costului estimat.
 * Nimic nu se blochează și nu se consumă credite.
 */

const INSTRUMENTED = Symbol.for("artfest.ai.instrumented");

/* metodele care pornesc un apel AI facturabil: grup -> metode */
const AI_METHODS = {
  responses: ["create"],
  images: ["edit", "generate"],
  chat: null, // chat.completions.create - tratat separat mai jos
};

function inputHints(body) {
  // doar numărul de imagini (pentru prețul în credite al grupării); fără conținut
  let imageCount = 0;
  const visit = (v) => {
    if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") {
      if (v.type === "input_image") imageCount += 1;
      if (Array.isArray(v.content)) v.content.forEach(visit);
    }
  };
  visit(body?.input);
  if (Array.isArray(body?.image)) imageCount += body.image.length;
  else if (body?.image) imageCount += 1;
  return { imageCount };
}

function instrumentCall(fn, thisArg, monitor) {
  return function instrumented(body, ...rest) {
    const ctx = currentAiContext();
    const feature = ctx?.feature || "unattributed";
    const startedAt = Date.now();
    const base = { feature, model: body?.model, input: inputHints(body) };
    monitor.begin?.(feature);
    let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      monitor.end?.(feature);
      monitor.record({ ...base, actor: aiActorFromContext(ctx), durationMs: Date.now() - startedAt, ...extra });
    };
    let result;
    try {
      result = fn.call(thisArg, body, ...rest);
    } catch (error) {
      finish({ error });
      throw error;
    }
    // SDK-ul întoarce un APIPromise (cu .withResponse etc.): îl returnăm NEschimbat
    if (result && typeof result.then === "function") {
      result.then(
        (response) => finish({ response }),
        (error) => finish({ error })
      );
    } else {
      finish({ response: result });
    }
    return result;
  };
}

/**
 * Învelește un client OpenAI (real sau simulat în teste) cu monitorizarea.
 * Restul proprietăților (files, models, withOptions etc.) rămân neschimbate;
 * withOptions întoarce tot un client instrumentat.
 */
export function instrumentOpenAiClient(client, { monitor = aiUsageMonitor } = {}) {
  if (!client || client[INSTRUMENTED]) return client;
  const groups = new Map();

  const wrapGroup = (name, group) => {
    if (!group || typeof group !== "object") return group;
    if (groups.has(name)) return groups.get(name);
    const methods = AI_METHODS[name];
    const wrapped = new Proxy(group, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (name === "chat" && prop === "completions" && value && typeof value === "object") {
          return new Proxy(value, {
            get(t, p, r) {
              const v = Reflect.get(t, p, r);
              return p === "create" && typeof v === "function" ? instrumentCall(v, t, monitor) : v;
            },
          });
        }
        if (methods && methods.includes(prop) && typeof value === "function") return instrumentCall(value, target, monitor);
        return value;
      },
    });
    groups.set(name, wrapped);
    return wrapped;
  };

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === INSTRUMENTED) return true;
      const value = Reflect.get(target, prop, receiver);
      if (prop === "withOptions" && typeof value === "function") {
        return (...args) => instrumentOpenAiClient(value.apply(target, args), { monitor });
      }
      if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(AI_METHODS, prop)) return wrapGroup(prop, value);
      // metodele clientului rulează pe clientul real (câmpurile private nu sunt accesibile prin Proxy)
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export const openai = instrumentOpenAiClient(
  new OpenAI({
    apiKey: process.env.OPENAI_API_KEY,
  })
);
