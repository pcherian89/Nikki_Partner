/** Something changed what Home should show (an email review, an item cleared): anyone caching Home forgets it. */
const hooks: (() => void)[] = [];
export const onHomeChange = (f: () => void) => {
  hooks.push(f);
};
export const homeChanged = () => {
  for (const f of hooks) f();
};
