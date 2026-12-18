// Hosted receiver URLs a build carries from GitHub Actions secrets
// (LINGER_DIAGNOSTICS_UPLOAD_URL, LINGER_SETUP_TELEMETRY_URL). The release
// pipeline provides them; forks, local builds and self-hosted builds have none,
// so hosted features stay hidden unless config.json names a receiver. The error
// never repeats the value, which comes from a secret.
export function hostedHttpsUrl(value, envName) {
  const url = value?.trim();
  if (!url) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (parsed?.protocol !== "https:" || parsed.username || parsed.password)
    throw new Error(
      `${envName} must be an https URL without a user name or password`,
    );
  return url;
}

export function hostedDiagnosticsUploadUrl(value) {
  return hostedHttpsUrl(value, "LINGER_DIAGNOSTICS_UPLOAD_URL");
}

export function hostedSetupTelemetryUrl(value) {
  return hostedHttpsUrl(value, "LINGER_SETUP_TELEMETRY_URL");
}
