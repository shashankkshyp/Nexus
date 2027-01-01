import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockLookup } = vi.hoisted(() => ({ mockLookup: vi.fn() }));

vi.mock("node:dns/promises", () => ({ lookup: mockLookup }));

import { assertSafePublicUrl, UnsafeUrlError } from "@/lib/url-safety";

const resolveTo = (...addresses: string[]) => {
  mockLookup.mockResolvedValue(
    addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
  );
};

const expectBlocked = async (url: string) => {
  await expect(assertSafePublicUrl(url)).rejects.toBeInstanceOf(UnsafeUrlError);
};

const expectAllowed = async (url: string) => {
  await expect(assertSafePublicUrl(url)).resolves.toBeUndefined();
};

beforeEach(() => {
  mockLookup.mockReset();
});

describe("assertSafePublicUrl", () => {
  describe("allowed public destinations", () => {
    it("allows public IPv4 and IPv6 literals", async () => {
      await expectAllowed("http://93.184.216.34/");
      await expectAllowed("https://93.184.216.34:8443/path");
      await expectAllowed("http://[2606:4700:4700::1111]/");
    });

    it("allows IPv4-mapped IPv6 literals that embed a public address", async () => {
      await expectAllowed("http://[::ffff:93.184.216.34]/");
    });

    it("allows DNS hostnames that resolve only to public addresses", async () => {
      resolveTo("93.184.216.34", "2606:4700:4700::1111");
      await expectAllowed("https://docs.example.com/start");
      expect(mockLookup).toHaveBeenCalledWith("docs.example.com", {
        all: true,
        verbatim: true,
      });
    });

    it("normalizes a trailing-dot FQDN and IDN hostnames", async () => {
      resolveTo("93.184.216.34");
      await expectAllowed("https://example.com./docs");
      await expectAllowed("https://münchen.example/");
      expect(mockLookup).toHaveBeenCalledWith("xn--mnchen-3ya.example", {
        all: true,
        verbatim: true,
      });
    });
  });

  describe("blocked IP literals", () => {
    it.each([
      ["unspecified", "http://0.0.0.0/"],
      ["private 10/8", "http://10.1.2.3/"],
      ["private 172.16/12", "http://172.16.5.5/"],
      ["private 192.168/16", "http://192.168.0.1/"],
      ["loopback", "http://127.0.0.1/"],
      ["link-local metadata", "http://169.254.169.254/latest/meta-data"],
      ["CGNAT", "http://100.64.0.1/"],
      ["reserved 240/4", "http://240.0.0.1/"],
      ["multicast", "http://224.0.0.1/"],
      ["broadcast", "http://255.255.255.255/"],
      ["IETF 192.0.0/24", "http://192.0.0.1/"],
      ["6to4 relay 192.88.99/24", "http://192.88.99.1/"],
      ["TEST-NET-1", "http://192.0.2.1/"],
      ["benchmarking 198.18/15", "http://198.18.0.1/"],
      ["TEST-NET-2", "http://198.51.100.1/"],
      ["TEST-NET-3", "http://203.0.113.1/"],
    ])("blocks %s", async (_label, url) => {
      await expectBlocked(url);
    });

    it("blocks alternative IPv4 representations", async () => {
      // The WHATWG URL parser canonicalizes these to 127.0.0.1.
      await expectBlocked("http://127.1/");
      await expectBlocked("http://2130706433/");
      await expectBlocked("http://0x7f.0.0.1/");
      await expectBlocked("http://0x7f000001/");
      await expectBlocked("http://0177.0.0.1/");
    });

    it.each([
      ["loopback", "http://[::1]/"],
      ["unspecified", "http://[::]/"],
      ["link-local", "http://[fe80::1]/"],
      ["unique local", "http://[fd00::1]/"],
      ["multicast", "http://[ff02::1]/"],
      ["documentation", "http://[2001:db8::1]/"],
      ["6to4", "http://[2002:7f00:1::]/"],
      ["teredo", "http://[2001::1]/"],
      ["NAT64 embedding private", "http://[64:ff9b::10.0.0.1]/"],
      ["IPv4-mapped private", "http://[::ffff:10.0.0.1]/"],
      ["IPv4-mapped loopback", "http://[::ffff:7f00:1]/"],
    ])("blocks IPv6 %s", async (_label, url) => {
      await expectBlocked(url);
    });
  });

  describe("blocked hostnames", () => {
    it.each([
      "http://localhost/",
      "http://localhost:3000/",
      "http://LOCALHOST/",
      "http://localhost./",
      "http://foo.localhost/",
      "http://printer.local/",
      "http://service.internal/",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://intranet/",
    ])("blocks %s without contacting DNS", async (url) => {
      await expectBlocked(url);
      expect(mockLookup).not.toHaveBeenCalled();
    });
  });

  describe("scheme and format validation", () => {
    it.each([
      "ftp://example.com/file",
      "file:///etc/passwd",
      "gopher://example.com/",
      "data:text/html,<h1>hi</h1>",
      "javascript:alert(1)",
    ])("rejects unsupported scheme %s", async (url) => {
      await expectBlocked(url);
    });

    it.each(["not a url", "example.com", "http://", "://example.com", ""])(
      "rejects malformed URL %j",
      async (url) => {
        await expectBlocked(url);
      },
    );
  });

  describe("DNS resolution outcomes", () => {
    it("blocks hostnames that resolve to a private address", async () => {
      resolveTo("10.0.0.5");
      await expectBlocked("https://internal.example.com/");
    });

    it("blocks hostnames with mixed public and private answers", async () => {
      resolveTo("93.184.216.34", "127.0.0.1");
      await expectBlocked("https://dual.example.com/");
    });

    it("fails closed when the hostname cannot be resolved", async () => {
      mockLookup.mockRejectedValue(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
      await expectBlocked("https://missing.example.com/");
    });

    it("fails closed when DNS returns no addresses", async () => {
      resolveTo();
      await expectBlocked("https://empty.example.com/");
    });
  });

  it("never includes resolved addresses in the rejection message", async () => {
    resolveTo("10.11.12.13");
    await expect(assertSafePublicUrl("https://leak.example.com/")).rejects.toThrow(
      expect.not.stringContaining("10.11.12.13"),
    );
  });
});
