import { defineSandbox } from "eve/sandbox";
import { defineSandboxProvider } from "eve/sandbox/provider";

const NoExecution = defineSandboxProvider({
  name: "ci-no-execution",
  environment() {
    return {
      async prepare() {
        return {};
      },
      async start() {
        throw new Error("Sandbox execution not authorized in this test");
      },
      async resume() {
        throw new Error("Sandbox execution not authorized in this test");
      },
      async onSessionEnd() {},
    };
  },
});
export const environment = NoExecution.environment({});
export default defineSandbox(() => environment.open());
