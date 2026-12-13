import type { MermaidConfig } from "mermaid";
import { themeColorScheme, themeHex, themeValue } from "./runtime.js";

/** Explicit roles replace Mermaid's independently maintained neutral palette. */
export function diagramThemeConfig(): MermaidConfig {
  const surface = themeHex("--diagram-surface");
  const node = themeHex("--diagram-node");
  const text = themeHex("--diagram-text");
  const border = themeHex("--diagram-border");
  const line = themeHex("--diagram-line");
  return {
    startOnLoad: false, securityLevel: "strict", theme: "base", suppressErrorRendering: true,
    // Model-provided init/frontmatter cannot override the app-owned theme.
    secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges", "theme", "themeVariables"],
    themeVariables: {
      darkMode: themeColorScheme() === "dark", fontFamily: themeValue("--font-ui"), background: surface,
      primaryColor: node, secondaryColor: node, tertiaryColor: node,
      primaryTextColor: text, secondaryTextColor: text, tertiaryTextColor: text, textColor: text,
      primaryBorderColor: border, secondaryBorderColor: border, tertiaryBorderColor: border,
      lineColor: line, defaultLinkColor: line, edgeLabelBackground: surface,
      clusterBkg: node, clusterBorder: border, titleColor: text,
      noteBkgColor: node, noteTextColor: text, noteBorderColor: border,
      actorBkg: node, actorTextColor: text, actorBorder: border, actorLineColor: line,
      signalColor: line, signalTextColor: text, labelBoxBkgColor: node, labelBoxBorderColor: border,
      labelTextColor: text, loopTextColor: text, activationBkgColor: node, activationBorderColor: border,
      errorBkgColor: node, errorTextColor: text,
    },
  };
}
