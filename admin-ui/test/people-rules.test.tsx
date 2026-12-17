// @vitest-environment jsdom
import { fireEvent, screen, waitFor } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { installMock, loggedIn, openApp, overviewBody, setupDom, type Mock } from "./setup";

setupDom();

const routes = (over: Record<string, any> = {}) => ({
  "GET state": () => ({ json: loggedIn }),
  "GET overview": () => ({ json: overviewBody() }),
  "GET settings": () => ({ json: { publicUrl: null, blobQuotaBytes: 10 * 1024 ** 3 } }),
  "GET settings/people": () => ({ json: { retentionDays: null, selfDelete: false } }),
  "PUT settings/people": (b: unknown) => ({ json: b }),
  ...over,
});
const puts = (mock: Mock) => mock.calls.filter((c) => c.method === "PUT" && c.path === "settings/people").map((c) => c.body);
const LABEL = "Days after the end (empty: keep)";

describe("settings: when access ends", () => {
  it("saves retention days and clears them with an empty field", async () => {
    const mock = installMock(routes());
    openApp("/settings");
    const field = (await screen.findByLabelText(LABEL)) as HTMLInputElement;
    expect(field.value).toBe("");
    fireEvent.input(field, { target: { value: "90" } });
    fireEvent.click(screen.getByRole("button", { name: "Save days" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save and delete" }));
    await screen.findByText("Saved.");
    fireEvent.input(screen.getByLabelText(LABEL), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save days" }));
    await waitFor(() => expect(puts(mock)).toEqual([{ retentionDays: 90 }, { retentionDays: null }]));
  });

  it("asks before saving a number, and sends nothing until confirmed", async () => {
    const mock = installMock(routes());
    openApp("/settings");
    fireEvent.input(await screen.findByLabelText(LABEL), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save days" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("30 days");
    expect(dialog.textContent).toContain("ended more than 30 days ago");
    expect(puts(mock)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save and delete" }));
    await waitFor(() => expect(puts(mock)).toEqual([{ retentionDays: 30 }]));
  });

  it("cancelling the question sends nothing and keeps the saved value", async () => {
    const mock = installMock(routes({ "GET settings/people": () => ({ json: { retentionDays: 90, selfDelete: false } }) }));
    openApp("/settings");
    fireEvent.input(await screen.findByLabelText(LABEL), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save days" }));
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(puts(mock)).toEqual([]);
    expect(screen.queryByText("Saved.")).toBeNull();
  });

  it("turning retention off saves at once, without a question", async () => {
    const mock = installMock(routes({ "GET settings/people": () => ({ json: { retentionDays: 90, selfDelete: false } }) }));
    openApp("/settings");
    fireEvent.input(await screen.findByLabelText(LABEL), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save days" }));
    await waitFor(() => expect(puts(mock)).toEqual([{ retentionDays: null }]));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("refuses 0 and 3651 before any request", async () => {
    const mock = installMock(routes());
    openApp("/settings");
    await screen.findByLabelText(LABEL);
    for (const bad of ["0", "3651", "1.5"]) {
      fireEvent.input(screen.getByLabelText(LABEL), { target: { value: bad } });
      fireEvent.click(screen.getByRole("button", { name: "Save days" }));
      expect((await screen.findByRole("alert")).textContent).toContain("whole number of days");
    }
    expect(puts(mock)).toEqual([]);
  });

  it("turns self-delete on with the switch", async () => {
    const mock = installMock(routes());
    openApp("/settings");
    const toggle = (await screen.findByRole("switch", { name: "People may delete their own account" })) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(puts(mock)).toEqual([{ selfDelete: true }]));
    await waitFor(() => expect((screen.getByRole("switch") as HTMLInputElement).checked).toBe(true));
  });

  it("says it in Czech", async () => {
    installMock(routes({ "GET settings/people": () => ({ json: { retentionDays: 30, selfDelete: true } }) }));
    openApp("/settings", "cs");
    await screen.findByText("Data po skončení přístupu");
    expect(((await screen.findByLabelText("Dní po konci (prázdné: ponechat)")) as HTMLInputElement).value).toBe("30");
  });
});
