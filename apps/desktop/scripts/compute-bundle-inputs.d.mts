export declare const BUNDLE_IDS: readonly [
  "web",
  "backend",
  "node-native-deps",
];

export declare const LOCALMODELS_BUNDLE_IDS: readonly [
  "localmodels",
  "localmodels-python",
];

export declare const ALL_BUNDLE_IDS: readonly [
  "web",
  "backend",
  "node-native-deps",
  "localmodels",
  "localmodels-python",
];

export declare const PLATFORM_TARGETS: readonly [
  "darwin-arm64",
  "win32-x64",
  "linux-x64",
];

export interface NativeDepsHashResult {
  readonly hash: string;
  readonly shortId: string;
  readonly packageCount: number;
  readonly packages: readonly {
    readonly name: string;
    readonly version: string;
    readonly integrity: string;
  }[];
}

export declare function computeNativeDepsHash(
  lockfileText: string,
  options?: {
    target?: string;
    nodeMajor?: string;
    externals?: readonly string[];
    runtimePackages?: readonly string[];
    extraSalts?: readonly string[];
  },
): NativeDepsHashResult;

export interface BundleInputHashResult {
  readonly bundleId: string;
  readonly arch: "noarch" | "per-target";
  readonly inputHash: string;
  readonly fileCount: number;
  readonly version?: string;
  readonly nativeDepsHash?: string;
  readonly nativeDepsShortId?: string;
}

export declare function validateExternalBundleEntry(
  bundleId: "localmodels" | "localmodels-python",
  entry: unknown,
  label?: string,
): void;

export declare function matchesPrevExternalBundle(
  entry:
    | {
        readonly inputHash?: string;
        readonly targets?: Record<string, Record<string, unknown>>;
      }
    | null
    | undefined,
  prevEntry:
    | {
        readonly inputHash?: string;
        readonly targets?: Record<string, Record<string, unknown>>;
      }
    | null
    | undefined,
  targets?: readonly string[],
): boolean;

export declare function computeLocalmodelsBundleSpecs(
  repoRoot: string,
  options?: {
    ref?: string | null;
    useFs?: boolean;
    targets?: readonly string[];
  },
): {
  readonly localmodels: {
    readonly bundleId: "localmodels";
    readonly arch: "per-target";
    readonly inputHash: string;
    readonly fileCount: number;
    readonly version: string;
    readonly cliContract?: string;
    readonly targets: Record<string, Record<string, unknown>>;
  };
  readonly "localmodels-python"?: {
    readonly bundleId: "localmodels-python";
    readonly arch: "per-target";
    readonly inputHash: string;
    readonly fileCount: number;
    readonly targets: Record<string, Record<string, unknown>>;
  };
} | null;

export declare function computeBundleInputHash(
  repoRoot: string,
  bundleId: string,
  options?: {
    ref?: string | null;
    target?: string | null;
    targets?: readonly string[];
    toolchain?: Record<string, string>;
    lockfileText?: string | null;
    useFs?: boolean;
    distributionsFromFs?: boolean;
  },
): BundleInputHashResult;

export interface BundlePlanEntry {
  readonly bundleId: string;
  readonly arch: "noarch" | "per-target";
  readonly action: "BUILD" | "REUSED" | "EXTERNAL";
  readonly external?: boolean;
  readonly inputHash: string;
  readonly fileCount: number;
  readonly version?: string;
  readonly cliContract?: string;
  readonly targets?: Record<string, Record<string, unknown>>;
  readonly nativeDepsHash?: string;
  readonly nativeDepsShortId?: string;
  readonly inherited?: unknown;
}

export interface BundleBuildPlan {
  readonly schema: 1;
  readonly ref: string;
  readonly nativeDepsHash: string;
  readonly nativeDepsShortId: string;
  readonly bundles: Record<string, BundlePlanEntry>;
  readonly toBuild: string[];
  readonly external: string[];
  readonly reused: string[];
}

export declare function resolveDbSchemaEpoch(
  repoRoot?: string,
  fallback?: number,
): number;

export declare function planBundleBuilds(
  repoRoot: string,
  options?: {
    ref?: string;
    useFs?: boolean;
    distributionsFromFs?: boolean;
    targets?: readonly string[];
    prevManifest?: unknown;
    toolchain?: Record<string, string>;
    lockfileText?: string | null;
  },
): BundleBuildPlan;
