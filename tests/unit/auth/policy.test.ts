import { describe, expect, it } from "vitest";
import { ownerClaimsForSignIn, ownerClaimsFromToken } from "@/server/auth/policy";

const owner = {
  issuer: "https://accounts.google.com",
  ownerSubject: "112233445566778899001",
} as const;
const account = {
  provider: "google",
  type: "oauth",
  providerAccountId: "112233445566778899001",
};
const profile = { iss: "https://accounts.google.com", sub: "112233445566778899001" };

describe("autorização do proprietário", () => {
  const claims = {
    sub: "112233445566778899001",
    ownerIssuer: "https://accounts.google.com",
    ownerVersion: 1,
  };

  it("emite somente os campos de identidade para a conta Google permitida", () => {
    expect(ownerClaimsForSignIn(owner, account, profile)).toEqual(claims);
  });

  it.each([
    ["provedor incorreto", { ...account, provider: "github" }, profile],
    ["tipo incorreto", { ...account, type: "credentials" }, profile],
    ["conta incorreta", { ...account, providerAccountId: "998877665544332211001" }, profile],
    ["emissor incorreto", account, { ...profile, iss: "https://other.example.invalid" }],
    ["subject incorreto", account, { ...profile, sub: "998877665544332211001" }],
    ["emissor ausente", account, { sub: profile.sub }],
    ["conta ausente", null, profile],
    ["perfil ausente", account, undefined],
  ] as const)("recusa a entrada com %s", (_scenario, candidateAccount, candidateProfile) => {
    expect(ownerClaimsForSignIn(owner, candidateAccount, candidateProfile)).toBeNull();
  });

  it("recusa uma sessão emitida antes da mudança do proprietário", () => {
    expect(
      ownerClaimsFromToken({ ...owner, ownerSubject: "998877665544332211001" }, claims),
    ).toBeNull();
  });

  it.each([
    {},
    { ...claims, ownerIssuer: "https://other.example.invalid" },
    { ...claims, ownerVersion: 2 },
    { ...claims, ownerVersion: "1" },
  ])("recusa um token com identidade inválida", (token) => {
    expect(ownerClaimsFromToken(owner, token)).toBeNull();
  });
});
