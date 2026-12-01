/**
 * The slice of `PaseoApi.hosts` this plugin uses. COMPAT(hostDirectory): `@getpaseo/client` has `hosts` since
 * 0.17 (connected hosts); the SDK pin here (0.12) doesn't, and hosts before it lack the field at runtime.
 * `list()` throws `unsupported_capability` on a daemon without `features.connectedHosts`.
 */
interface HostDirectoryApi {
  hosts?: { list(): Promise<{ self: { serverId: string } }> };
}

/**
 * This daemon's own server id (`hosts.list().self.serverId`), stable for its `PASEO_HOME`. `null` when the
 * host can't say: before connected hosts, no agent here has a parent on another host anyway. Asked once;
 * a failure other than a missing capability is asked again next time.
 */
export function selfServerId(): (api: object) => Promise<string | null> {
  let known: Promise<string | null> | undefined;
  return (api) => {
    known ??= (async () => {
      const hosts = (api as HostDirectoryApi).hosts;
      if (!hosts) return null;
      try {
        return (await hosts.list()).self.serverId;
      } catch (error) {
        if ((error as { code?: unknown }).code === "unsupported_capability") return null;
        known = undefined;
        console.error("[status] could not read this daemon's server id", error);
        return null;
      }
    })();
    return known;
  };
}
