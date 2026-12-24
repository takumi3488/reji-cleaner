import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { SeverityNumber } from "@opentelemetry/api-logs";

import { meter, otelLogger, shutdownTelemetry, withSpan } from "./telemetry";

// url.full span attributes must not carry userinfo credentials (OTel semconv)
function sanitizeUrl(url: string): string {
	try {
		const u = new URL(url);
		u.username = "";
		u.password = "";
		return u.toString();
	} catch {
		return url;
	}
}

// Metric instruments
const httpRequestDuration = meter.createHistogram(
	"reji_cleaner.http.client.duration",
	{ description: "Duration of registry HTTP requests", unit: "ms" },
);
const manifestsDeletedCounter = meter.createCounter(
	"reji_cleaner.manifests.deleted",
	{ description: "Number of manifests deleted (or would be in dry-run)" },
);
const manifestsKeptCounter = meter.createCounter(
	"reji_cleaner.manifests.kept",
	{ description: "Number of manifests kept" },
);
const repositoriesProcessedCounter = meter.createCounter(
	"reji_cleaner.repositories.processed",
	{ description: "Number of repositories processed" },
);

// Configuration interface
interface Config {
	registryUrl: string;
	username?: string;
	password?: string;
	dryRun: boolean;
	repositories?: string[]; // Process only specific repositories if specified
	deleteUntagged?: boolean; // Whether to also delete untagged manifests
	retentionCount: number; // Number of latest 'other' tags to retain (default: 5, semver and cache tags each keep 1)
}

// Semver pattern to match semantic versioning tags
// Matches: v1.0.0, 1.0.0, v1.2.3-beta, 1.0.0-rc.1, etc.
const SEMVER_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-[\w.]+)?(?:\+[\w.]+)?$/;

function isSemverTag(tag: string): boolean {
	return SEMVER_PATTERN.test(tag);
}

// Buildcache tag pattern — excluded from deletion entirely.
// Matches: buildcache, buildcache-*
const BUILDCACHE_PATTERN = /^buildcache(-.*)?$/i;

function isBuildcacheTag(tag: string): boolean {
	return BUILDCACHE_PATTERN.test(tag);
}

// Cache tag pattern to match cache-related tags
// Matches: cache, cache-*, *-cache, etc.
const CACHE_PATTERN = /^cache(-.*)?$|^.*-cache$/i;

function isCacheTag(tag: string): boolean {
	return CACHE_PATTERN.test(tag);
}

// Timestamp tag pattern: YYYYmmddHHMMSS (14-digit numeric)
const TIMESTAMP_PATTERN =
	/^\d{4}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])([01]\d|2[0-3])([0-5]\d){2}$/;

function isTimestampTag(tag: string): boolean {
	return TIMESTAMP_PATTERN.test(tag);
}

// Tag information
interface TagInfo {
	name: string;
	digest: string;
	created?: string;
	size?: number;
}

// Docker Registry API response types
interface DockerManifest {
	mediaType?: string;
	config?: {
		digest: string;
	};
	history?: Array<{
		v1Compatibility: string;
	}>;
	// manifest list / OCI image index 用
	manifests?: Array<{
		mediaType: string;
		digest: string;
		size?: number;
		platform?: {
			architecture: string;
			os: string;
		};
		annotations?: Record<string, string>;
	}>;
	annotations?: Record<string, string>;
}

interface DockerConfig {
	created?: string;
	config?: {
		Labels?: Record<string, string>;
	};
}

// OCI Referrers API response
interface ReferrersResponse {
	manifests?: Array<{
		mediaType: string;
		digest: string;
		artifactType?: string;
	}>;
}

// SLSA Provenance / in-toto attestation
interface Attestation {
	predicate?: {
		runDetails?: {
			metadata?: {
				startedOn?: string;
				finishedOn?: string;
			};
		};
		// SLSA v0.2 format
		metadata?: {
			buildStartedOn?: string;
			buildFinishedOn?: string;
		};
	};
}

// Helper for colored output
const colors = {
	reset: "\x1b[0m",
	red: "\x1b[31m",
	green: "\x1b[32m",
	yellow: "\x1b[33m",
	blue: "\x1b[34m",
	magenta: "\x1b[35m",
	cyan: "\x1b[36m",
};

class DockerRegistryClient {
	private config: Config;
	private authHeader?: string;

	constructor(config: Config) {
		this.config = config;
		if (config.username && config.password) {
			const auth = Buffer.from(
				`${config.username}:${config.password}`,
			).toString("base64");
			this.authHeader = `Basic ${auth}`;
		}
	}

	private log(level: "info" | "warn" | "error" | "success", message: string) {
		const levelColors = {
			info: colors.blue,
			warn: colors.yellow,
			error: colors.red,
			success: colors.green,
		};
		const color = levelColors[level];
		const levelText = level.toUpperCase().padEnd(7);
		console.log(`${color}[${levelText}]${colors.reset} ${message}`);

		const severities = {
			info: SeverityNumber.INFO,
			warn: SeverityNumber.WARN,
			error: SeverityNumber.ERROR,
			success: SeverityNumber.INFO,
		};
		otelLogger.emit({
			severityNumber: severities[level],
			severityText: level.toUpperCase(),
			// eslint-disable-next-line no-control-regex -- strip ANSI color codes from telemetry
			body: message.replace(/\x1b\[[0-9;]*m/g, ""),
		});
	}

	private getHeaders(additionalHeaders?: HeadersInit): HeadersInit {
		const headers: HeadersInit = {
			Accept: [
				"application/vnd.docker.distribution.manifest.v2+json",
				"application/vnd.docker.distribution.manifest.list.v2+json",
				"application/vnd.oci.image.manifest.v1+json",
				"application/vnd.oci.image.index.v1+json",
			].join(", "),
			...additionalHeaders,
		};
		if (this.authHeader) {
			// @ts-expect-error HeadersInit also allows arrays and Headers
			headers.Authorization = this.authHeader;
		}
		return headers;
	}

	// fetch wrapper that records a client span and request duration metric
	private async otelFetch(
		url: string,
		init?: RequestInit,
		options?: { expectedStatuses?: number[] },
	): Promise<Response> {
		const method = init?.method || "GET";
		return withSpan(
			`HTTP ${method}`,
			{
				kind: SpanKind.CLIENT,
				attributes: {
					"http.request.method": method,
					"url.full": sanitizeUrl(url),
				},
			},
			async (span) => {
				const start = performance.now();
				try {
					const response = await fetch(url, init);
					span.setAttribute("http.response.status_code", response.status);
					if (
						response.status >= 400 &&
						!options?.expectedStatuses?.includes(response.status)
					) {
						span.setStatus({ code: SpanStatusCode.ERROR });
					}
					return response;
				} finally {
					httpRequestDuration.record(performance.now() - start, {
						"http.request.method": method,
					});
				}
			},
		);
	}

	async checkAPI(): Promise<boolean> {
		try {
			const response = await this.otelFetch(`${this.config.registryUrl}/v2/`, {
				headers: this.getHeaders(),
			});
			return response.ok;
		} catch (error) {
			this.log("error", `Failed to connect to registry: ${error}`);
			return false;
		}
	}

	async getRepositories(): Promise<string[]> {
		if (this.config.repositories && this.config.repositories.length > 0) {
			return this.config.repositories;
		}

		try {
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/_catalog`,
				{
					headers: this.getHeaders(),
				},
			);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			const data = (await response.json()) as { repositories: string[] };
			return data.repositories || [];
		} catch (error) {
			this.log("error", `Failed to get repositories: ${error}`);
			return [];
		}
	}

	async getTags(repository: string): Promise<string[]> {
		try {
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/tags/list`,
				{
					headers: this.getHeaders(),
				},
			);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			const data = (await response.json()) as { tags: string[] };
			return data.tags || [];
		} catch (error) {
			this.log("warn", `Failed to get tags for ${repository}: ${error}`);
			return [];
		}
	}

	async getManifestDigest(
		repository: string,
		reference: string,
	): Promise<string | null> {
		try {
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/manifests/${reference}`,
				{
					method: "HEAD",
					headers: this.getHeaders(),
				},
			);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			const digest = response.headers.get("docker-content-digest");
			return digest;
		} catch (error) {
			this.log(
				"warn",
				`Failed to get digest for ${repository}:${reference}: ${error}`,
			);
			return null;
		}
	}

	async getManifest(
		repository: string,
		reference: string,
	): Promise<DockerManifest | null> {
		try {
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/manifests/${reference}`,
				{
					headers: this.getHeaders(),
				},
			);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			return (await response.json()) as DockerManifest;
		} catch (error) {
			this.log(
				"warn",
				`Failed to get manifest for ${repository}:${reference}: ${error}`,
			);
			return null;
		}
	}

	async getConfig(
		repository: string,
		digest: string,
	): Promise<DockerConfig | null> {
		try {
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/blobs/${digest}`,
				{
					headers: this.getHeaders(),
				},
			);
			if (!response.ok) {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
			return (await response.json()) as DockerConfig;
		} catch (error) {
			this.log(
				"warn",
				`Failed to get config for ${repository}@${digest}: ${error}`,
			);
			return null;
		}
	}

	async getReferrers(
		repository: string,
		digest: string,
	): Promise<ReferrersResponse | null> {
		try {
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/referrers/${digest}`,
				{
					headers: this.getHeaders(),
				},
				// 404 means no referrers exist for this manifest, which is normal per
				// OCI dist-spec 1.1 — don't surface it as an error span.
				{ expectedStatuses: [404] },
			);
			if (!response.ok) {
				return null;
			}
			return (await response.json()) as ReferrersResponse;
		} catch {
			return null;
		}
	}

	async getAttestationBuildTime(
		repository: string,
		manifestDigest: string,
	): Promise<string | null> {
		try {
			const referrers = await this.getReferrers(repository, manifestDigest);
			if (!referrers?.manifests) return null;

			// Find attestation manifest (SLSA provenance or in-toto)
			const attestationManifest = referrers.manifests.find(
				(m) =>
					m.artifactType?.includes("intoto") ||
					m.artifactType?.includes("provenance") ||
					m.mediaType.includes("intoto") ||
					m.mediaType.includes("attestation"),
			);

			if (!attestationManifest) return null;

			// Fetch the attestation blob
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/blobs/${attestationManifest.digest}`,
				{
					headers: this.getHeaders(),
				},
			);

			if (!response.ok) return null;

			const attestation = (await response.json()) as Attestation;

			// SLSA v1.0 format: predicate.runDetails.metadata.startedOn
			if (attestation.predicate?.runDetails?.metadata?.startedOn) {
				return attestation.predicate.runDetails.metadata.startedOn;
			}

			// SLSA v0.2 format: predicate.metadata.buildStartedOn
			if (attestation.predicate?.metadata?.buildStartedOn) {
				return attestation.predicate.metadata.buildStartedOn;
			}

			return null;
		} catch {
			return null;
		}
	}

	private isManifestList(manifest: DockerManifest): boolean {
		const mt = manifest.mediaType;
		if (
			mt === "application/vnd.docker.distribution.manifest.list.v2+json" ||
			mt === "application/vnd.oci.image.index.v1+json"
		) {
			return true;
		}
		// mediaType未設定でもmanifests配列があればindex扱い
		return Array.isArray(manifest.manifests) && manifest.manifests.length > 0;
	}

	// manifest list内からattestation等を除いた実イメージのdigestを選択(amd64優先)
	private pickPrimaryChildDigest(manifest: DockerManifest): string | null {
		if (!manifest.manifests || manifest.manifests.length === 0) return null;
		const real = manifest.manifests.filter((m) => {
			const arch = m.platform?.architecture;
			const isAttestation =
				m.annotations?.["vnd.docker.reference.type"] ===
					"attestation-manifest" ||
				arch === "unknown" ||
				m.platform?.os === "unknown";
			return !isAttestation;
		});
		const amd64 = real.find((m) => m.platform?.architecture === "amd64");
		return (amd64 ?? real[0])?.digest ?? null;
	}

	async getTagCreatedTime(
		repository: string,
		tag: string,
	): Promise<string | null> {
		try {
			let manifest = await this.getManifest(repository, tag);
			if (!manifest) return null;

			// manifest list (OCI Image Index) の場合
			if (this.isManifestList(manifest)) {
				// 1. Index自体のannotations
				const indexCreated =
					manifest.annotations?.["org.opencontainers.image.created"];
				if (indexCreated) return indexCreated;

				// 2. 子マニフェスト(amd64優先)を辿る
				const childDigest = this.pickPrimaryChildDigest(manifest);
				if (!childDigest) return null;
				const child = await this.getManifest(repository, childDigest);
				if (!child) return null;
				manifest = child;
			}

			// For manifest v2
			if (manifest.config?.digest) {
				const config = await this.getConfig(repository, manifest.config.digest);

				// 1. Try config.created first
				if (config?.created) {
					return config.created;
				}

				// 2. Try org.opencontainers.image.created label
				const ociCreated =
					config?.config?.Labels?.["org.opencontainers.image.created"];
				if (ociCreated) {
					return ociCreated;
				}
			}

			// Get from v1 compatibility information
			if (manifest.history?.[0]?.v1Compatibility) {
				const v1Data = JSON.parse(manifest.history[0].v1Compatibility);
				if (v1Data.created) {
					return v1Data.created;
				}
			}

			// 3. Try attestation buildStartedOn
			const manifestDigest = await this.getManifestDigest(repository, tag);
			if (manifestDigest) {
				const attestationTime = await this.getAttestationBuildTime(
					repository,
					manifestDigest,
				);
				if (attestationTime) {
					return attestationTime;
				}
			}

			return null;
		} catch (error) {
			this.log(
				"warn",
				`Failed to get created time for ${repository}:${tag}: ${error}`,
			);
			return null;
		}
	}

	async deleteManifest(repository: string, digest: string): Promise<boolean> {
		if (this.config.dryRun) {
			this.log("warn", `[DRY RUN] Would delete: ${repository}@${digest}`);
			return true;
		}

		try {
			this.log("info", `Deleting manifest: ${repository}@${digest}`);
			const response = await this.otelFetch(
				`${this.config.registryUrl}/v2/${repository}/manifests/${digest}`,
				{
					method: "DELETE",
					headers: this.getHeaders(),
				},
			);

			if (response.status === 202) {
				this.log("success", `Successfully deleted: ${repository}@${digest}`);
				return true;
			} else {
				throw new Error(`HTTP ${response.status}: ${response.statusText}`);
			}
		} catch (error) {
			this.log("error", `Failed to delete ${repository}@${digest}: ${error}`);
			return false;
		}
	}

	async processRepository(
		repository: string,
	): Promise<{ deleted: number; kept: number }> {
		return withSpan(
			"processRepository",
			{ attributes: { "reji_cleaner.repository": repository } },
			async (span) => {
				const result = await this.processRepositoryInner(repository);
				span.setAttributes({
					"reji_cleaner.manifests.deleted": result.deleted,
					"reji_cleaner.manifests.kept": result.kept,
				});
				repositoriesProcessedCounter.add(1);
				manifestsDeletedCounter.add(result.deleted, {
					repository,
					dry_run: String(this.config.dryRun),
				});
				manifestsKeptCounter.add(result.kept, { repository });
				return result;
			},
		);
	}

	private async processRepositoryInner(
		repository: string,
	): Promise<{ deleted: number; kept: number }> {
		this.log(
			"info",
			`Processing repository: ${colors.cyan}${repository}${colors.reset}`,
		);

		const tags = await this.getTags(repository);
		if (tags.length === 0) {
			this.log("warn", `No tags found in repository: ${repository}`);
			return { deleted: 0, kept: 0 };
		}

		// Collect tag information
		const tagInfoList: TagInfo[] = [];
		const digestToTags = new Map<string, string[]>();

		for (const tag of tags) {
			const digest = await this.getManifestDigest(repository, tag);
			if (!digest) continue;

			// buildcache tags are kept regardless of creation time, so skip the
			// expensive manifest/config/referrers chain that getTagCreatedTime walks.
			const created = isBuildcacheTag(tag)
				? null
				: await this.getTagCreatedTime(repository, tag);
			tagInfoList.push({ name: tag, digest, created: created || undefined });

			// Group tags by digest
			const existingTags = digestToTags.get(digest) || [];
			existingTags.push(tag);
			digestToTags.set(digest, existingTags);
		}

		// Sort by creation time (those without time go last)
		if (tagInfoList.length === 0) {
			this.log(
				"warn",
				`Could not determine any tags for repository: ${repository}`,
			);
			return { deleted: 0, kept: 0 };
		}

		const sortByCreated = (a: TagInfo, b: TagInfo) => {
			if (!a.created && !b.created) return 0;
			if (!a.created) return 1;
			if (!b.created) return -1;
			return b.created.localeCompare(a.created);
		};

		// Categorize tags into buildcache, semver, cache, timestamp, and others
		const buildcacheTags: TagInfo[] = [];
		const semverTags: TagInfo[] = [];
		const cacheTags: TagInfo[] = [];
		const timestampTags: TagInfo[] = [];
		const otherTags: TagInfo[] = [];

		for (const tag of tagInfoList) {
			if (isBuildcacheTag(tag.name)) {
				buildcacheTags.push(tag);
			} else if (isSemverTag(tag.name)) {
				semverTags.push(tag);
			} else if (isCacheTag(tag.name)) {
				cacheTags.push(tag);
			} else if (isTimestampTag(tag.name)) {
				timestampTags.push(tag);
			} else {
				otherTags.push(tag);
			}
		}

		// Sort each category by creation time (timestamp tags sorted by tag name descending)
		semverTags.sort(sortByCreated);
		cacheTags.sort(sortByCreated);
		timestampTags.sort((a, b) => b.name.localeCompare(a.name));
		otherTags.sort(sortByCreated);

		// Apply retention rules:
		// - Buildcache tags: keep all (excluded from deletion)
		// - Semver tags: keep only the latest 1
		// - Cache tags: keep only the latest 1
		// - Other tags: keep up to retentionCount (default 5)
		const tagsToKeep: TagInfo[] = [];

		// Keep all buildcache tags
		if (buildcacheTags.length > 0) {
			tagsToKeep.push(...buildcacheTags);
			this.log("info", `Buildcache tags: keeping all ${buildcacheTags.length}`);
		}

		// Keep latest semver tag (1)
		if (semverTags.length > 0) {
			tagsToKeep.push(semverTags[0]);
			this.log("info", `Semver tags: keeping latest 1 of ${semverTags.length}`);
		}

		// Keep latest cache tag (1)
		if (cacheTags.length > 0) {
			tagsToKeep.push(cacheTags[0]);
			this.log("info", `Cache tags: keeping latest 1 of ${cacheTags.length}`);
		}

		// Keep latest timestamp tag (1)
		if (timestampTags.length > 0) {
			tagsToKeep.push(timestampTags[0]);
			this.log(
				"info",
				`Timestamp tags: keeping latest 1 of ${timestampTags.length}`,
			);
		}

		// Keep up to retentionCount other tags
		const retentionCount = this.config.retentionCount;
		const otherTagsToKeep = otherTags.slice(0, retentionCount);
		tagsToKeep.push(...otherTagsToKeep);
		if (otherTags.length > 0) {
			this.log(
				"info",
				`Other tags: keeping ${otherTagsToKeep.length} of ${otherTags.length}`,
			);
		}

		// Collect digests to keep
		const digestsToKeep = new Set<string>();
		for (const tag of tagsToKeep) {
			digestsToKeep.add(tag.digest);
		}

		// Log retention info
		this.log(
			"info",
			`Retaining ${colors.green}${tagsToKeep.length}${colors.reset} tag(s):`,
		);
		for (const tag of tagsToKeep) {
			let typeIndicator = "";
			if (isBuildcacheTag(tag.name)) {
				typeIndicator = ` ${colors.yellow}[buildcache]${colors.reset}`;
			} else if (isSemverTag(tag.name)) {
				typeIndicator = ` ${colors.magenta}[semver]${colors.reset}`;
			} else if (isCacheTag(tag.name)) {
				typeIndicator = ` ${colors.cyan}[cache]${colors.reset}`;
			} else if (isTimestampTag(tag.name)) {
				typeIndicator = ` ${colors.blue}[timestamp]${colors.reset}`;
			}
			this.log(
				"info",
				`  - ${colors.green}${tag.name}${colors.reset}${typeIndicator} (created: ${tag.created || "unknown"})`,
			);
		}

		// Determine targets for deletion
		const digestsToDelete = new Set<string>();

		for (const [digest, associatedTags] of digestToTags.entries()) {
			if (digestsToKeep.has(digest)) {
				this.log(
					"info",
					`Keeping: ${colors.green}${digest.substring(0, 12)}...${colors.reset} (tags: ${associatedTags.join(", ")})`,
				);
			} else {
				this.log(
					"info",
					`Marking for deletion: ${colors.yellow}${digest.substring(0, 12)}...${colors.reset} (tags: ${associatedTags.join(", ")})`,
				);
				digestsToDelete.add(digest);
			}
		}

		// Execute deletion
		let deleted = 0;
		for (const digest of digestsToDelete) {
			if (await this.deleteManifest(repository, digest)) {
				deleted++;
			}
		}

		return { deleted, kept: digestsToKeep.size };
	}

	async cleanup(): Promise<void> {
		return withSpan(
			"cleanup",
			{
				attributes: {
					"reji_cleaner.registry_url": sanitizeUrl(this.config.registryUrl),
					"reji_cleaner.dry_run": this.config.dryRun,
				},
			},
			() => this.cleanupInner(),
		);
	}

	private async cleanupInner(): Promise<void> {
		this.log("info", "=".repeat(60));
		this.log("info", "Docker Registry Cleanup Script");
		this.log(
			"info",
			`Registry URL: ${colors.cyan}${sanitizeUrl(this.config.registryUrl)}${colors.reset}`,
		);
		this.log(
			"info",
			`Dry run mode: ${this.config.dryRun ? `${colors.yellow}ENABLED` : `${colors.green}DISABLED`}${colors.reset}`,
		);
		this.log(
			"info",
			`Tag retention: buildcache=${colors.yellow}all${colors.reset}, semver=${colors.magenta}1${colors.reset}, cache=${colors.cyan}1${colors.reset}, other=${colors.green}${this.config.retentionCount}${colors.reset}`,
		);
		this.log("info", "=".repeat(60));

		// Check API connection
		if (!(await this.checkAPI())) {
			this.log("error", "Failed to connect to Docker Registry API");
			// Throw instead of process.exit so pending telemetry can be flushed
			throw new Error("Failed to connect to Docker Registry API");
		}

		// Get repository list
		const repositories = await this.getRepositories();
		if (repositories.length === 0) {
			this.log("warn", "No repositories found");
			return;
		}

		this.log("info", `Found ${repositories.length} repositories`);

		// Statistics
		let totalDeleted = 0;
		let totalKept = 0;

		// Process each repository
		for (const repository of repositories) {
			const result = await this.processRepository(repository);
			totalDeleted += result.deleted;
			totalKept += result.kept;
			this.log("info", "-".repeat(60));
		}

		// Summary
		this.log("info", "=".repeat(60));
		this.log("success", "Cleanup completed!");
		this.log(
			"info",
			`Total manifests deleted: ${colors.red}${totalDeleted}${colors.reset}`,
		);
		this.log(
			"info",
			`Total manifests kept: ${colors.green}${totalKept}${colors.reset}`,
		);

		if (this.config.dryRun) {
			this.log(
				"warn",
				"This was a dry run. Set dryRun=false to actually delete manifests.",
			);
			this.log(
				"warn",
				"Note: Registry garbage collection must be run after deletion to reclaim disk space.",
			);
			this.log(
				"warn",
				"Run: docker exec registry registry garbage-collect /etc/docker/registry/config.yml",
			);
		}
	}
}

// Main execution
async function main() {
	// Load configuration from environment variables
	const config: Config = {
		registryUrl: process.env.REGISTRY_URL || "http://localhost:5000",
		username: process.env.REGISTRY_USER,
		password: process.env.REGISTRY_PASS,
		dryRun: process.env.DRY_RUN !== "false", // Default is true
		repositories: process.env.REPOSITORIES?.split(",").filter((r) => r.trim()),
		deleteUntagged: process.env.DELETE_UNTAGGED === "true",
		retentionCount: Number.parseInt(process.env.RETENTION_COUNT || "5", 10),
	};

	const client = new DockerRegistryClient(config);

	try {
		await client.cleanup();
	} catch (error) {
		console.error(
			`${colors.red}[ERROR]${colors.reset} Unexpected error:`,
			error,
		);
		process.exitCode = 1;
	} finally {
		// Flush traces/metrics/logs before the short-lived process exits
		await shutdownTelemetry();
	}
}

// Execute
if (require.main === module) {
	main().catch(console.error);
}

export { type Config, DockerRegistryClient };
