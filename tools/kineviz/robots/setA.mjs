// Scheme A: Quaternius robots (three.js RobotExpressive, CC0), a different main colour and pose/expression per role; ext uses the Quaternius flying robot
export const RE = "/m/dl/robotexpressive/RobotExpressive.glb";
const EYE = process.env.EYES === "glow" ? { color: "#0d1a2a", emissive: "#7fe9ff", ei: 0.55 } : { color: "#141a26" };
const body = (main, extra = {}) => ({ Main: { color: main, roughness: 0.55, metalness: 0.1 }, Grey: { color: "#c9d2e0", roughness: 0.6 }, Black: EYE, ...extra });
export const SET = {
  user:      { src: RE, opts: { clip: "Wave", t: 0.64, colors: body("#eef2f8") }, note: "white, waving" },
  architect: { src: RE, opts: { clip: "ThumbsUp", t: 0.87, colors: body("#f5b83d") }, note: "gold, thumbs up" },
  ux:        { src: RE, opts: { clip: "Dance", t: 0.5, colors: body("#ff7ab8") }, note: "pink, head-tilt dance step" },
  backend:   { src: RE, opts: { clip: "Yes", t: 0.58, colors: body("#4d7cff") }, note: "blue, nodding" },
  frontend:  { src: RE, opts: { clip: "Dance", t: 2.67, colors: body("#27d3c3") }, note: "teal, arms open (dance step)" },
  qa:        { src: RE, opts: { clip: "Jump", t: 0.25, colors: body("#86d93f"), morph: { Surprised: 0.8 } }, note: "grass green, jumping (surprised face)" },
  reviewer:  { src: RE, opts: { clip: "No", t: 0.58, colors: body("#a27bff") }, note: "purple, shaking head" },
  security:  { src: RE, opts: { clip: "Punch", t: 0.29, colors: body("#ef4f5a"), morph: { Angry: 0.9 } }, note: "red, punching (stern face)" },
  devops:    { src: RE, opts: { clip: "Running", t: 0.14, colors: body("#ff8a33") }, note: "orange, running" },
  docs:      { src: RE, opts: { clip: "Wave", t: 0.28, colors: body("#7fc8ff") }, note: "sky blue, hand raised explaining" },
  ext:       { src: "/m/dl/pp/lF3jeRJwiH.glb", opts: { clip: "Idle", t: 0.5, colors: { "Material.001": "#8f6bff", Main: "#8f6bff", Material: { color: "#5ff0ff", emissive: "#2fd8ff", ei: 0.8 }, "Material.002": "#c9d2e0", Main2: "#c9d2e0" } }, note: "Quaternius flying robot (external)" },
};
