import { bindings, defineConfig, exports, triggers } from "cf/config";

/**
 * Secret-like files were detected but not read or migrated: .env.example. Only `secrets.required` entries are migrated.
 * @see https://developers.cloudflare.com/workers/configuration/secrets/
 */

/**
 * Wrangler environments are selected through ctx.mode and the cf --mode flag.
 * @see https://developers.cloudflare.com/workers/wrangler/environments/
 */

/**
 * D1 migrations are applied separately with `cf d1 migrations apply <database id> --dir portal/migrations`;
 * the cf binding has no migrations_dir option.
 */

export default defineConfig((ctx) => {
	switch (ctx.mode) {
		case "staging": {
			return {
				worker: {
					name: "riding-lookup-staging",
					compatibilityDate: "2024-09-23",
					compatibilityFlags: [
						"nodejs_compat",
					],
					entrypoint: "./workers/app.ts",
					workersDev: true,
					observability: {
						enabled: true,
					},
					triggers: [
						triggers.scheduled({
							schedule: "0 */6 * * *",
						}),
					],
					env: {
						BATCH_SIZE: bindings.json(50),
						BATCH_TIMEOUT: bindings.json(30000),
						GEOCODING_TIMEOUT: bindings.json(10000),
						LOOKUP_TIMEOUT: bindings.json(15000),
						TOTAL_TIMEOUT: bindings.json(60000),
						RATE_LIMIT: bindings.json(100),
						GEOCODER: bindings.text("google"),
						ODA_GEOCODING_ENABLED: bindings.text("true"),
						ODA_PROVINCES: bindings.text("AB,BC,MB,NB,NT,NS,ON,PE,QC,SK"),
						ODA_MIN_CONFIDENCE: bindings.text("0.6"),
						ODA_NN_MAX_CANDIDATES: bindings.text("50"),
						ODA_MAX_REVERSE_DISTANCE_METERS: bindings.text("25000"),
						ODA_MAX_AMBIGUOUS_MATCHES: bindings.text("5"),
						SPATIAL_DB_ENABLED: bindings.text("true"),
						ODA_SUGGEST_ENABLED: bindings.text("false"),
						ODA_SUGGEST_LIMIT: bindings.text("7"),
						FREE_MONTHLY_ALLOWANCE: bindings.text("1000"),
						DEMO_RATE_LIMIT: bindings.text("30"),
						PAID_RATE_LIMIT: bindings.text("100"),
						ALERTS_ENABLED: bindings.text("true"),
						ENVIRONMENT: bindings.text("staging"),
						STRIPE_METER_EVENT_NAME: bindings.text("riding_lookup_api_call"),
						AUTH_TRUSTED_ORIGINS: bindings.text("https://riding-lookup-staging.chester-hill-solutions.workers.dev"),
						BASE_URL: bindings.text("https://riding-lookup-staging.chester-hill-solutions.workers.dev"),
						PUBLIC_API_BASE_URL: bindings.text("https://riding-lookup-staging.chester-hill-solutions.workers.dev"),
						PUBLIC_API_HOSTS: bindings.text("riding-lookup-staging.chester-hill-solutions.workers.dev"),
						PAID_CHECKOUT_ENABLED: bindings.text("false"),
						UPLOAD_CHECKOUT_ENABLED: bindings.text("true"),
						EMAIL_FROM: bindings.text("CanCoder <noreply@chsolutions.ca>"),
						FOUNDER_USER_IDS: bindings.text(""),
						// Secrets: .dev.vars locally, Worker secrets in production.
						AUTH_SECRET: bindings.secret(),
						SESSION_SECRET: bindings.secret(),
						STRIPE_SECRET_KEY: bindings.secret(),
						STRIPE_WEBHOOK_SECRET: bindings.secret(),
						RESEND_API_KEY: bindings.secret(),
						DEMO_BROWSER_API_KEY: bindings.secret(),
						BASIC_AUTH: bindings.secret(),
						PROJECTION_ADMIN_SECRET: bindings.secret(),
						MAPBOX_TOKEN: bindings.secret(),
						GOOGLE_MAPS_KEY: bindings.secret(),
						OFFER_SIGNING_SECRET: bindings.secret(),
						X402_FACILITATOR_TOKEN: bindings.secret(),
						ODA_DB: bindings.d1({
							name: "oda-addresses-staging",
							id: "ddc57d33-273b-41d0-b4f9-cd7545110be9",
						}),
						RIDING_DB: bindings.d1({
							name: "riding-lookup-db-staging",
							id: "b78db82b-2ee3-40f0-a52a-15f93706790d",
						}),
						PORTAL_DB: bindings.d1({
							name: "cancoder-portal-staging",
							id: "16c693a1-6432-4064-966a-5860da5cb389",
						}),
						GEOCODING_CACHE: bindings.kv({
							id: "420ccb1d5ffa4ee1806f15c28785b006",
						}),
						LOOKUP_CACHE: bindings.kv({
							id: "eaa5ed634c30410f8f0b7d680de7ad31",
						}),
						WEBHOOKS: bindings.kv({
							id: "1e6ef0958b124067a0f453ea451c8667",
						}),
						API_KEYS: bindings.kv({
							id: "363048976bc74248b091f69510a1b759",
						}),
						X402_RECEIPTS: bindings.kv({
							id: "bf549c66a0dc435c9d86ba18cd7db82f",
						}),
						RIDINGS: bindings.r2({
							name: "ridings-staging",
						}),
						QUEUE_MANAGER: bindings.durableObject({
							/**
							 * cf migrate: `QUEUE_MANAGER` binds to `QueueManagerDO`, which this Worker exports. Use `exports.QueueManagerDO` from `cloudflare:workers` (or `ctx.exports.QueueManagerDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `QUEUE_MANAGER` from `worker.env`. `exports` needs a `compatibilityDate` of `2025-11-17` or later, or the `enable_ctx_exports` compatibility flag.
							 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
							 */
							worker: "riding-lookup-staging",
							exportName: "QueueManagerDO",
						}),
						CIRCUIT_BREAKER_DO: bindings.durableObject({
							/**
							 * cf migrate: `CIRCUIT_BREAKER_DO` binds to `CircuitBreakerDO`, which this Worker exports. Use `exports.CircuitBreakerDO` from `cloudflare:workers` (or `ctx.exports.CircuitBreakerDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `CIRCUIT_BREAKER_DO` from `worker.env`. `exports` needs a `compatibilityDate` of `2025-11-17` or later, or the `enable_ctx_exports` compatibility flag.
							 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
							 */
							worker: "riding-lookup-staging",
							exportName: "CircuitBreakerDO",
						}),
						API_KEY_USAGE: bindings.durableObject({
							/**
							 * cf migrate: `API_KEY_USAGE` binds to `ApiKeyUsageDO`, which this Worker exports. Use `exports.ApiKeyUsageDO` from `cloudflare:workers` (or `ctx.exports.ApiKeyUsageDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `API_KEY_USAGE` from `worker.env`. `exports` needs a `compatibilityDate` of `2025-11-17` or later, or the `enable_ctx_exports` compatibility flag.
							 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
							 */
							worker: "riding-lookup-staging",
							exportName: "ApiKeyUsageDO",
						}),
					},
					exports: {
						QueueManagerDO: exports.durableObject({
							storage: "sqlite",
						}),
						CircuitBreakerDO: exports.durableObject({
							storage: "sqlite",
						}),
						ApiKeyUsageDO: exports.durableObject({
							storage: "sqlite",
						}),
					},
				},
			};
		}
		default: {
			return {
				worker: {
					name: "riding-lookup",
					compatibilityDate: "2024-09-23",
					compatibilityFlags: [
						"nodejs_compat",
					],
					entrypoint: "./workers/app.ts",
					workersDev: true,
					observability: {
						enabled: true,
					},
					domains: [
						"cancoder.chesterhillsolutions.ca",
					],
					triggers: [
						triggers.scheduled({
							schedule: "0 */6 * * *",
						}),
					],
					env: {
						BATCH_SIZE: bindings.json(50),
						BATCH_TIMEOUT: bindings.json(30000),
						GEOCODING_TIMEOUT: bindings.json(10000),
						LOOKUP_TIMEOUT: bindings.json(15000),
						TOTAL_TIMEOUT: bindings.json(60000),
						RATE_LIMIT: bindings.json(100),
						GEOCODER: bindings.text("google"),
						ODA_GEOCODING_ENABLED: bindings.text("true"),
						ODA_PROVINCES: bindings.text("AB,BC,MB,NB,NT,NS,ON,PE,QC,SK"),
						ODA_MIN_CONFIDENCE: bindings.text("0.6"),
						ODA_NN_MAX_CANDIDATES: bindings.text("50"),
						ODA_MAX_REVERSE_DISTANCE_METERS: bindings.text("25000"),
						ODA_MAX_AMBIGUOUS_MATCHES: bindings.text("5"),
						SPATIAL_DB_ENABLED: bindings.text("true"),
						ODA_SUGGEST_ENABLED: bindings.text("true"),
						ODA_SUGGEST_LIMIT: bindings.text("7"),
						FREE_MONTHLY_ALLOWANCE: bindings.text("1000"),
						DEMO_RATE_LIMIT: bindings.text("30"),
						PAID_RATE_LIMIT: bindings.text("100"),
						ALERTS_ENABLED: bindings.text("true"),
						ENVIRONMENT: bindings.text("production"),
						BASE_URL: bindings.text("https://cancoder.chesterhillsolutions.ca"),
						AUTH_TRUSTED_ORIGINS: bindings.text("https://riding-lookup.chester-hill-solutions.workers.dev,https://cancoder.chesterhillsolutions.ca"),
						PUBLIC_API_BASE_URL: bindings.text("https://cancoder.chesterhillsolutions.ca"),
						PUBLIC_API_HOSTS: bindings.text("cancoder.chesterhillsolutions.ca,riding-lookup.chester-hill-solutions.workers.dev"),
						PAID_CHECKOUT_ENABLED: bindings.text("false"),
						UPLOAD_CHECKOUT_ENABLED: bindings.text("true"),
						EMAIL_FROM: bindings.text("CanCoder <noreply@chsolutions.ca>"),
						FOUNDER_USER_IDS: bindings.text(""),
						// Secrets: .dev.vars locally, Worker secrets in production.
						AUTH_SECRET: bindings.secret(),
						SESSION_SECRET: bindings.secret(),
						STRIPE_SECRET_KEY: bindings.secret(),
						STRIPE_WEBHOOK_SECRET: bindings.secret(),
						RESEND_API_KEY: bindings.secret(),
						DEMO_BROWSER_API_KEY: bindings.secret(),
						BASIC_AUTH: bindings.secret(),
						PROJECTION_ADMIN_SECRET: bindings.secret(),
						MAPBOX_TOKEN: bindings.secret(),
						GOOGLE_MAPS_KEY: bindings.secret(),
						OFFER_SIGNING_SECRET: bindings.secret(),
						X402_FACILITATOR_TOKEN: bindings.secret(),
						ODA_DB: bindings.d1({
							name: "oda-addresses",
							id: "1e8710be-6de1-4003-a8fa-69907f867096",
						}),
						RIDING_DB: bindings.d1({
							name: "riding-lookup-db",
							id: "64e55bc2-0e52-46bb-a9cd-56bf465464dc",
						}),
						PORTAL_DB: bindings.d1({
							name: "cancoder-portal",
							id: "27a4c465-62d3-4bfc-b311-a97f72d7ac50",
						}),
						GEOCODING_CACHE: bindings.kv({
							id: "e1ebe0d5eb39443e89d854526d97a6b6",
						}),
						LOOKUP_CACHE: bindings.kv({
							id: "4c86b30f085146429527b7b232347a79",
						}),
						WEBHOOKS: bindings.kv({
							id: "3b23842cd96b40369311f52298a987cf",
						}),
						API_KEYS: bindings.kv({
							id: "2d0152b0958c48fab4a98b3046e0c08e",
						}),
						X402_RECEIPTS: bindings.kv({
							id: "8dba512f75124b348cd6790a7f59b663",
						}),
						RIDINGS: bindings.r2({
							name: "ridings",
						}),
						QUEUE_MANAGER: bindings.durableObject({
							/**
							 * cf migrate: `QUEUE_MANAGER` binds to `QueueManagerDO`, which this Worker exports. Use `exports.QueueManagerDO` from `cloudflare:workers` (or `ctx.exports.QueueManagerDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `QUEUE_MANAGER` from `worker.env`. `exports` needs a `compatibilityDate` of `2025-11-17` or later, or the `enable_ctx_exports` compatibility flag.
							 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
							 */
							worker: "riding-lookup",
							exportName: "QueueManagerDO",
						}),
						CIRCUIT_BREAKER_DO: bindings.durableObject({
							/**
							 * cf migrate: `CIRCUIT_BREAKER_DO` binds to `CircuitBreakerDO`, which this Worker exports. Use `exports.CircuitBreakerDO` from `cloudflare:workers` (or `ctx.exports.CircuitBreakerDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `CIRCUIT_BREAKER_DO` from `worker.env`. `exports` needs a `compatibilityDate` of `2025-11-17` or later, or the `enable_ctx_exports` compatibility flag.
							 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
							 */
							worker: "riding-lookup",
							exportName: "CircuitBreakerDO",
						}),
						API_KEY_USAGE: bindings.durableObject({
							/**
							 * cf migrate: `API_KEY_USAGE` binds to `ApiKeyUsageDO`, which this Worker exports. Use `exports.ApiKeyUsageDO` from `cloudflare:workers` (or `ctx.exports.ApiKeyUsageDO`) instead: it's typed, and in a Preview it stays inside the Preview. Then remove `API_KEY_USAGE` from `worker.env`. `exports` needs a `compatibilityDate` of `2025-11-17` or later, or the `enable_ctx_exports` compatibility flag.
							 * @see https://developers.cloudflare.com/workers/runtime-apis/context/#exports
							 */
							worker: "riding-lookup",
							exportName: "ApiKeyUsageDO",
						}),
					},
					exports: {
						QueueManagerDO: exports.durableObject({
							storage: "sqlite",
						}),
						CircuitBreakerDO: exports.durableObject({
							storage: "sqlite",
						}),
						ApiKeyUsageDO: exports.durableObject({
							storage: "sqlite",
						}),
					},
				},
			};
		}
	}
});
