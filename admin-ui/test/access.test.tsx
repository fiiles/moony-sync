// @vitest-environment jsdom
import { fireEvent, screen, waitFor, within } from "@testing-library/preact";
import { describe, expect, it } from "vitest";
import { parseAccessForm } from "../src/components/AccessModal";
import { installMock, loggedIn, openApp, person, setupDom } from "./setup";

setupDom();

const NONE = { validUntil: null, quotaBytes: null, maxProfiles: null };
const detail = (access: Record<string, unknown>) => ({ ...person(), access, vaults: [] });

describe("person access", () => {
  it("shows no end, the limit per profile and the default of 5 for a person without limits", async () => {
    installMock({ "GET state": () => ({ json: loggedIn }), "GET people/p1": () => ({ json: detail(NONE) }) });
    openApp("/people/p1");
    await screen.findByText("No end");
    expect(screen.getByText("Per profile, from Settings")).toBeTruthy();
    expect(screen.getByText("5 (default)")).toBeTruthy();
    expect(screen.queryByText("Access has ended. The devices can only read.")).toBeNull();
  });

  it("says when access has ended", async () => {
    installMock({ "GET state": () => ({ json: loggedIn }), "GET people/p1": () => ({ json: detail({ ...NONE, validUntil: 1_700_000_000 }) }) });
    openApp("/people/p1");
    await screen.findByText("Access has ended. The devices can only read.");
  });

  it("edits the three limits and sends them in one PUT", async () => {
    const mock = installMock({
      "GET state": () => ({ json: loggedIn }),
      "GET people/p1": () => ({ json: detail(NONE) }),
      "PUT people/p1/access": (b) => ({ json: detail(b) }),
    });
    openApp("/people/p1");
    fireEvent.click(await screen.findByRole("button", { name: "Edit access" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.input(within(dialog).getByLabelText("Valid until"), { target: { value: "2027-12-10" } });
    fireEvent.input(within(dialog).getByLabelText("Storage limit (MiB)"), { target: { value: "2048" } });
    fireEvent.input(within(dialog).getByLabelText("Profiles at most"), { target: { value: "2" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.calls.find((c) => c.method === "PUT")?.body).toEqual({
      validUntil: Date.UTC(2027, 11, 10, 23, 59, 59) / 1000,
      quotaBytes: 2048 * 1024 * 1024,
      maxProfiles: 2,
    });
    expect(screen.getByText("Dec 10, 2027")).toBeTruthy();
    expect(screen.getByText("2 GB")).toBeTruthy();
  });

  it("refuses values that are not valid before any request", async () => {
    const mock = installMock({ "GET state": () => ({ json: loggedIn }), "GET people/p1": () => ({ json: detail(NONE) }) });
    openApp("/people/p1");
    fireEvent.click(await screen.findByRole("button", { name: "Edit access" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.input(within(dialog).getByLabelText("Profiles at most"), { target: { value: "0" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Check the values");
    expect(mock.calls.some((c) => c.method === "PUT")).toBe(false);
  });

  it("says it in Czech", async () => {
    installMock({ "GET state": () => ({ json: loggedIn }), "GET people/p1": () => ({ json: detail(NONE) }) });
    openApp("/people/p1", "cs");
    await screen.findByText("Bez konce");
    expect(screen.getByRole("button", { name: "Upravit přístup" })).toBeTruthy();
  });

  it("parseAccessForm: empty fields are none, bad ones refuse the whole form", () => {
    expect(parseAccessForm("", "", "")).toEqual(NONE);
    expect(parseAccessForm("", "300", "1")).toEqual({ validUntil: null, quotaBytes: 300 * 1024 * 1024, maxProfiles: 1 });
    for (const bad of [["2027-02-30", "", ""], ["", "1.5", ""], ["", "-1", ""], ["", "", "101"], ["", "1073741825", ""]]) {
      expect([bad, parseAccessForm(bad[0]!, bad[1]!, bad[2]!)]).toEqual([bad, null]);
    }
  });
});

describe("person access, exact values", () => {
  it("changing only the profiles sends the stored end and storage limit unchanged", async () => {
    const stored = { validUntil: 1_798_761_600, quotaBytes: 1_500_000_000, maxProfiles: 3 };
    const mock = installMock({
      "GET state": () => ({ json: loggedIn }),
      "GET people/p1": () => ({ json: detail(stored) }),
      "PUT people/p1/access": (b) => ({ json: detail(b) }),
    });
    openApp("/people/p1");
    fireEvent.click(await screen.findByRole("button", { name: "Edit access" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.input(within(dialog).getByLabelText("Profiles at most"), { target: { value: "4" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mock.calls.find((c) => c.method === "PUT")?.body).toEqual({ ...stored, maxProfiles: 4 });
  });
});
