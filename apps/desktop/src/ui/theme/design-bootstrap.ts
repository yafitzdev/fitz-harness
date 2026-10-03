import { restoreDesign } from "./designs.js";

// Built as a tiny classic script: no deferred module, host API, or native bridge.
// A saved design must apply before the app stylesheet's first paint.
restoreDesign(document.documentElement);
