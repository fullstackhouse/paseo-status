import { describe, expect, it, vi } from "vitest";
import { selfServerId } from "../server/hosts";

const directory = (serverId: string) => ({ self: { serverId, label: "b" }, hosts: [] });

describe("selfServerId", () => {
  it("reads this daemon's server id from the host directory, once", async () => {
    const list = vi.fn(async () => directory("srv_b"));
    const read = selfServerId();
    expect(await read({ hosts: { list } })).toBe("srv_b");
    expect(await read({ hosts: { list } })).toBe("srv_b");
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("knows none on a host without connected hosts, and stops asking", async () => {
    const read = selfServerId();
    expect(await read({})).toBeNull();
    const list = vi.fn(async () => {
      throw Object.assign(new Error("Update the managing daemon to use connected hosts"), { code: "unsupported_capability" });
    });
    const other = selfServerId();
    expect(await other({ hosts: { list } })).toBeNull();
    expect(await other({ hosts: { list } })).toBeNull();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("knows none after a passing failure, and asks again next time", async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(directory("srv_b"));
    const read = selfServerId();
    expect(await read({ hosts: { list } })).toBeNull();
    expect(await read({ hosts: { list } })).toBe("srv_b");
  });
});
