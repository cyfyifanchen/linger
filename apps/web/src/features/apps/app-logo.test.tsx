import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppLogo } from "./app-logo";

describe("AppLogo", () => {
  it("renders a clean monogram fallback immediately while an external logo is loading or stalled", () => {
    const { container } = render(
      <AppLogo name="Slack" url="https://logos.composio.dev/api/slack" />,
    );

    const fallback = screen.getByRole("img", { name: "Slack icon" });
    expect(fallback).toBeVisible();
    expect(fallback).toHaveTextContent("S");

    const image = container.querySelector("img");
    expect(image).not.toBeNull();
    expect(image).toHaveClass("opacity-0", "absolute", "inset-0");
  });

  it("reveals the external image and hides the fallback once loaded with valid dimensions", () => {
    const { container } = render(
      <AppLogo name="Linear" url="https://logos.composio.dev/api/linear" />,
    );

    const image = container.querySelector("img")!;
    Object.defineProperty(image, "naturalWidth", {
      configurable: true,
      value: 64,
    });
    fireEvent.load(image);

    expect(
      screen.queryByRole("img", { name: "Linear icon" }),
    ).not.toBeInTheDocument();
    expect(image).toHaveClass("opacity-100");
    expect(image).not.toHaveClass("absolute");
  });

  it("keeps the fallback and unmounts the broken image when loading fails or returns zero width", () => {
    const { container, rerender } = render(
      <AppLogo name="Notion" url="https://logos.composio.dev/api/notion" />,
    );

    fireEvent.error(container.querySelector("img")!);

    expect(screen.getByRole("img", { name: "Notion icon" })).toBeVisible();
    expect(container.querySelector("img")).toBeNull();

    // Switching to another URL retries while showing the fallback until loaded.
    rerender(
      <AppLogo name="Notion" url="https://logos.composio.dev/api/notion-v2" />,
    );
    const nextImage = container.querySelector("img")!;
    Object.defineProperty(nextImage, "naturalWidth", {
      configurable: true,
      value: 0,
    });
    fireEvent.load(nextImage);

    expect(screen.getByRole("img", { name: "Notion icon" })).toBeVisible();
    expect(container.querySelector("img")).toBeNull();
  });

  it("uses the vector icon fallback at small sizes or without a URL", () => {
    const { container } = render(<AppLogo name="Gmail" size="sm" />);

    const fallback = screen.getByRole("img", { name: "Gmail icon" });
    expect(fallback).toBeVisible();
    expect(fallback.querySelector("svg")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("uses the single canonical Composio logo URL and shared vector fallback across app keys", () => {
    const { container, rerender } = render(
      <AppLogo appKey="github" name="GitHub" />,
    );
    const githubImg = container.querySelector("img");
    expect(githubImg).toHaveAttribute(
      "src",
      "https://logos.composio.dev/api/github",
    );
    // Offline load failure falls back to the shared GitHub vector icon, never a letter monogram.
    fireEvent.error(githubImg!);
    const githubFallback = screen.getByRole("img", { name: "GitHub icon" });
    expect(githubFallback.querySelector("svg")).not.toBeNull();
    expect(githubFallback).not.toHaveTextContent("G");

    // Self-authorized Feishu Mail renders the shared mail icon instead of a gray letter "F".
    rerender(<AppLogo appKey="feishu_mail" name="Feishu Mail" />);
    const feishuFallback = screen.getByRole("img", {
      name: "Feishu Mail icon",
    });
    expect(feishuFallback.querySelector("svg")).not.toBeNull();
    expect(feishuFallback).not.toHaveTextContent("F");
    expect(container.querySelector("img")).toBeNull();

    // Composio shares its official logo URL across Settings and provider_key cards.
    rerender(<AppLogo appKey="composio" name="Composio" />);
    expect(container.querySelector("img")).toHaveAttribute(
      "src",
      "https://logos.composio.dev/api/composio",
    );
  });
});
