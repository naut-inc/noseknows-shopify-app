import { describe, it, expect } from "vitest";
import {
  isValidEmail,
  isDisposableEmail,
  normalizeEmail,
} from "../../app/lib/email-validation.server";

describe("isValidEmail", () => {
  it("accepts standard email", () => {
    expect(isValidEmail("user@example.com")).toBe(true);
  });

  it("rejects no @", () => {
    expect(isValidEmail("userexample.com")).toBe(false);
  });

  it("rejects whitespace", () => {
    expect(isValidEmail("user @example.com")).toBe(false);
  });

  it("rejects >254 chars", () => {
    const long = "a".repeat(250) + "@b.com";
    expect(isValidEmail(long)).toBe(false);
  });
});

describe("isDisposableEmail", () => {
  it("detects known disposable domain", () => {
    expect(isDisposableEmail("test@mailinator.com")).toBe(true);
  });

  it("detects case-insensitive", () => {
    expect(isDisposableEmail("test@Mailinator.COM")).toBe(true);
  });

  it("allows non-disposable", () => {
    expect(isDisposableEmail("user@gmail.com")).toBe(false);
  });
});

describe("normalizeEmail", () => {
  it("lowercases non-Gmail emails", () => {
    expect(normalizeEmail("USER@Example.COM")).toBe("user@example.com");
  });

  it("trims whitespace", () => {
    expect(normalizeEmail("  user@example.com  ")).toBe("user@example.com");
  });

  it("removes Gmail plus alias", () => {
    expect(normalizeEmail("user+shop@gmail.com")).toBe("user@gmail.com");
  });

  it("removes Gmail plus alias with multiple plus signs", () => {
    expect(normalizeEmail("user+a+b+c@gmail.com")).toBe("user@gmail.com");
  });

  it("removes dots from Gmail local part", () => {
    expect(normalizeEmail("j.smith@gmail.com")).toBe("jsmith@gmail.com");
  });

  it("combines Gmail alias and dot removal", () => {
    expect(normalizeEmail("j.smith+news@gmail.com")).toBe("jsmith@gmail.com");
  });

  it("normalizes googlemail.com to gmail.com", () => {
    expect(normalizeEmail("user@googlemail.com")).toBe("user@gmail.com");
  });

  it("normalizes googlemail.com with alias and dots", () => {
    expect(normalizeEmail("j.smith+news@googlemail.com")).toBe(
      "jsmith@gmail.com",
    );
  });

  it("does not remove dots for non-Gmail", () => {
    expect(normalizeEmail("first.last@example.com")).toBe(
      "first.last@example.com",
    );
  });

  it("does not remove plus alias for non-Gmail", () => {
    expect(normalizeEmail("user+tag@example.com")).toBe("user+tag@example.com");
  });

  it("handles uppercase Gmail correctly", () => {
    expect(normalizeEmail("J.SMITH+News@GMAIL.COM")).toBe("jsmith@gmail.com");
  });

  it("returns input unchanged if invalid format", () => {
    expect(normalizeEmail("noatsign")).toBe("noatsign");
  });
});
