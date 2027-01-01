// The made-up parts of the server: signing in as someone who doesn't exist, and
// the test controls. A real sign-in takes the place of the first, and the
// second is only added when it's given to startApp.

// The token is just the person's DID.
export const createPretendSignIn = (people) => ({
  caller(request) {
    const did = /^Pretend (\S+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!people.some((p) => p.did === did))
      throw Object.assign(new Error("Sign in first."), { status: 401 });
    return did;
  },
  files: { "/session.js": "public/pretend.js" },
});

export const testRoutes = ({ clock, test }) => ({
  "GET /test/state": () => test.state(),
  "POST /test/clock": ({ now }) => {
    if (!Number.isFinite(now) || now < 0 || now > 7e12)
      throw Object.assign(new Error("Bad time"), { status: 400 });
    clock.set(now);
    return test.wake();
  },
  "POST /test/real-time": () => {
    clock.reset();
    return test.state();
  },
  "POST /test/asleep": ({ asleep }) => test.sleep(!!asleep),
  "POST /test/start-over": () => test.startOver(),
});
