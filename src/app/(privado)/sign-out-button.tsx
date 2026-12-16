"use client";

import { signOut } from "next-auth/react";
import { LogOut } from "lucide-react";

export function SignOutButton() {
  return (
    <button
      className="button-quiet sign-out-button"
      onClick={() => void signOut({ callbackUrl: "/entrar" })}
    >
      <LogOut size={17} aria-hidden="true" />
      <span>Sair</span>
    </button>
  );
}
