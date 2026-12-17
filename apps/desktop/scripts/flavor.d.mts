export interface BuildFlavorSelection {
  readonly id: string;
  readonly overrides: Record<string, unknown> | null;
}

export declare function normalizeHttpsFeedUrl(
  raw: string,
  label?: string,
): string;

export declare function readFlavorsTable(
  desktopDir: string,
): Record<string, Record<string, unknown>>;

export declare function resolveBuildFlavor(
  desktopDir: string,
  rawFlavor?: string,
  env?: Record<string, string | undefined>,
): BuildFlavorSelection;

export declare function ed25519PublicKeySpkiBase64(
  pem: string,
  label?: string,
): string;

export declare function localInstallationFlavorDefines(
  flavor: BuildFlavorSelection,
  updatePublicKey?: string | null,
): Record<string, string>;

export declare function readStableUpdatePublicKey(desktopDir: string): string;

export declare function resolveBuildUpdatePublicKey(
  desktopDir: string,
  flavor: BuildFlavorSelection,
  env?: Record<string, string | undefined>,
): string | null;

export declare function desktopFlavorDefines(
  flavor: BuildFlavorSelection,
  updatePublicKey?: string | null,
): Record<string, string>;
