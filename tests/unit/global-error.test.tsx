// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";

const { captureExceptionMock } = vi.hoisted(() => ({
  captureExceptionMock: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  captureException: captureExceptionMock,
}));

import GlobalError from "@/app/global-error";

describe("GlobalError", () => {
  beforeEach(() => {
    captureExceptionMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("reports the error to Sentry without exposing sensitive details", () => {
    const error = Object.assign(
      new Error("Database connection string leaked: postgres://secret"),
      { digest: "internal-digest-999" },
    );

    render(<GlobalError error={error} reset={vi.fn()} />);

    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledWith(error);

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Something went wrong" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /Nexus failed to render this page due to an unexpected error/i,
      ),
    ).toBeInTheDocument();

    expect(
      screen.queryByText(/Database connection string leaked/i),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/internal-digest-999/i)).not.toBeInTheDocument();
  });

  it("provides a keyboard-operable recovery action that invokes reset", () => {
    const reset = vi.fn();
    const error = new Error("Transient render failure");

    render(<GlobalError error={error} reset={reset} />);

    const retryButton = screen.getByRole("button", { name: "Try again" });
    expect(retryButton).toBeEnabled();

    retryButton.focus();
    expect(retryButton).toHaveFocus();

    fireEvent.click(retryButton);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it("falls back to reloading the page when reset is not provided", () => {
    const reloadMock = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, reload: reloadMock },
    });

    render(<GlobalError error={new Error("Root layout failure")} />);

    const retryButton = screen.getByRole("button", { name: "Try again" });
    fireEvent.click(retryButton);

    expect(reloadMock).toHaveBeenCalledTimes(1);
  });
});
