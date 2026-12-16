"use client";

import { useState } from "react";
import Image from "next/image";
import { LoaderCircle } from "lucide-react";
import { signIn } from "next-auth/react";

export function SignInButton() {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button
        className="google-sign-in"
        disabled={pending}
        onClick={async () => {
          setPending(true);
          setFailed(false);
          try {
            await signIn("google", { callbackUrl: "/painel" });
          } catch {
            setFailed(true);
            setPending(false);
          }
        }}
      >
        {pending ? (
          <LoaderCircle
            size={18}
            className="button-spinner"
            aria-hidden="true"
          />
        ) : (
          <Image
            src="/icons/google.svg"
            width={18}
            height={18}
            alt=""
            aria-hidden="true"
          />
        )}
        {pending ? "Abrindo acesso…" : "Entrar com Google"}
      </button>
      {failed && (
        <p className="form-error" role="alert">
          Não foi possível abrir o acesso. Tente novamente.
        </p>
      )}
    </>
  );
}
