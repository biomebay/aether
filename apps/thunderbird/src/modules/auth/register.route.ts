import Elysia, { t } from "elysia";
import { auth } from "./auth.model";
import { buildRouteSummary } from "#/lib/routes";
import { wrapError } from "@repo/shared/lib/helpers"
import { botValidator, validateAuthStatus } from "#/lib/validators";
import { withData, withError } from "#/shared/schemas";
import { registerSchema } from "@repo/shared/schemas/auth";
import { ipPlugin } from "#/lib/plugins/index";
import { register } from "./register.model";
import { isProduction } from "#/shared/env";
import { getOption } from "#/shared/constants/options";
import { allowRequest } from "#/shared/services/rate-limit";
import { recordAuthEvent } from "./auth-events.model";

const registerValidator = () => new Elysia()
  .onBeforeHandle(async ({ status }) => {
    const isEnabled = await getOption("registrationEnabled");
    if (!isEnabled) throw status(400, "AUTHORIZATION_DISABLED");
  })
  .as("scoped");

const ipValidator = () => new Elysia()
  .use(ipPlugin())
  .onBeforeHandle(async ({ ip, status }) => {
    if (!isProduction) return;

    // Anti multi-account heuristic: three registrations per IP per day. A Redis
    // counter replaces the old `AUTH` lookup, which disappears with the legacy
    // table and only ever counted forever.
    if (!(await allowRequest("register:ip", ip, 3, 24 * 60 * 60))) {
      throw status(400, wrapError("IP_RESTRICTIONS"));
    }
  })
  .as("scoped");

export const registerRoute = new Elysia()
  .group("/register", app => app
    .use(botValidator())
    .use(registerValidator())
    .use(validateAuthStatus())
    .use(ipValidator())
    .post("/", async ({ status, body: { findout, nickname, password: passInputPass }, ip, headers }) => {
      const existsUser = await auth.getExistsUser(nickname);
      if (existsUser.result) {
        throw status(400, wrapError("USER_EXISTS"));
      }

      const passIsSafe = await auth.validatePassword(passInputPass);
      if (!passIsSafe) {
        throw status(400, wrapError("PASSWORD_IS_UNSAFE"));
      }

      const passHash = await Bun.password.hash(passInputPass, {
        algorithm: "bcrypt",
        cost: 10,
      });

      const data = await register.createUser({
        nickname,
        findout,
        password: passHash,
        ip,
      });

      await recordAuthEvent({
        nickname: data.nickname,
        event: "register",
        result: "success",
        ip,
        userAgent: headers["user-agent"] ?? null,
        metadata: { findoutProvided: Boolean(findout) },
      });

      return { data };
    }, {
      body: registerSchema,
      response: {
        200: withData(
          t.Object({
            nickname: t.String(),
          }),
        ),
        400: withError(
          t.UnionEnum([
            "USER_EXISTS",
            "PASSWORD_IS_UNSAFE",
            "AUTHORIZATION_DISABLED",
            "IP_RESTRICTIONS",
            "TOKEN_IS_NOT_PROVIDED",
            "TOKEN_NOT_FOUND",
            "CAP_UNAVAILABLE",
          ]),
        ),
        500: withError(),
      },
      detail: {
        summary: buildRouteSummary("Register"),
      },
    },
    )
  );
