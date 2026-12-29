import { expect, it } from "vitest";
import { contributeStatusScreen, type ScreenHost } from "../client/status-screen";

const Screen = () => null;
function contributed(host: Partial<ScreenHost>) {
  const ids: string[] = [];
  let select: ((context: never) => unknown) | undefined;
  contributeStatusScreen(
    {
      addScreen: ({ id }) => void ids.push(`screen ${id}`),
      addCommandCenterItem: (item) => {
        ids.push(`command ${item.id}`);
        select = item.onSelect as typeof select;
      },
      ...host,
    } as ScreenHost,
    Screen,
  );
  return { ids, select };
}

it("leaves every workspace to Paseo's Workspaces screen where there is one", () => {
  expect(contributed({ openWorkspaces: () => undefined }).ids).toEqual([]);
});

it("keeps the Status screen and its command on a Paseo without one", () => {
  const { ids, select } = contributed({});
  expect(ids).toEqual(["screen status", "command open-all-status"]);
  const opened: unknown[] = [];
  select!({ openScreen: (target: unknown) => opened.push(target) } as never);
  expect(opened).toEqual([{ screenId: "status" }]);
});
