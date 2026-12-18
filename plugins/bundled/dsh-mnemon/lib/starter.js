import { t as prepareStarterResolution } from "./starter-resolution-VRur6IIV.js";
//#region src/starter.ts
const name = "dsh-mnemon-starter";
const provide = ["mnemonStarterReady"];
async function apply(ctx) {
	await prepareStarterResolution(ctx);
	ctx.provide("mnemonStarterReady", true);
}
//#endregion
export { apply, name, provide };
