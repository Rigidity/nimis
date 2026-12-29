import { basename } from "node:path";
import { identityOf, type SignInChecker } from "../main/accounts";

/** Finds a different made-up user signed in to every account's folder, as nothing really is with the fake agent. */
export const fakeSignIn: SignInChecker = async (provider, home) => {
  const email = `${home === null ? provider : basename(home)}@example.com`;
  return { identity: identityOf(email, "Example"), email, plan: "max", workspace: "Example" };
};
