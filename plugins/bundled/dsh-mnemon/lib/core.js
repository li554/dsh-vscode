import { t as provideMemoryRuntime } from "./runtime-n9n3jqyw.js";
//#region src/core/plugin.ts
const name = "dsh-mnemon-core";
const provide = ["mnemonMemory"];
const inject = [];
function apply(context) {
	provideMemoryRuntime(context);
}
//#endregion
export { apply, inject, name, provide };
