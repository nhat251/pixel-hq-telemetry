import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "pixel-hq-telemetry",
		compatibilityDate: "2026-12-07",
		entrypoint,
		env: {
			DB: bindings.d1({
				name: "pixel-hq-telemetry",
				id: "f690a7e8-5db1-4388-939b-6f108bf93e43",
			}),
		},
	},
});
