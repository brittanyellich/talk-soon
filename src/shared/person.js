// Ties calls to the person who was signed in when this was made. Once it's
// someone else, or nobody, they refuse: before sending anything, and again
// before handing back an answer that was already on its way. So a job one person
// started can never carry on as the next.
export function tieTo(isStillThem) {
  const check = () => {
    if (!isStillThem())
      throw Object.assign(new Error("You're not signed in as the same person any more, so this stopped."), { code: "PersonChanged" });
  };
  return {
    check,
    call: (work) => async (...args) => {
      check();
      try {
        return await work(...args);
      } finally {
        check();
      }
    },
  };
}
