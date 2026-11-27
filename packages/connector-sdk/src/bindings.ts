/**
 * Binding options (`Capability.bindings`): the choices only the owner makes,
 * each with the schema a run reads the approved value with, so
 * `RunContext.binding(option)` is typed by the option.
 */
import * as z from 'zod';
import type { BindingOption, BindingValue, ChoiceBinding, ListBinding } from './connector.ts';
import type { DeclaredRefusal } from './errors.ts';

/** A binding option that is a list of IDs, such as which calendars: 1 to `max`, each 1 to 512 characters. */
export function listBinding<const Name extends string>(option: {
  name: Name;
  max: number;
  default: string[];
  /** The refusal for an ID with a control character, in the code the apps know. */
  invalid: DeclaredRefusal;
}): ListBinding<Name> {
  return {
    ...option,
    type: 'list',
    schema: z.array(z.string().min(1).max(512)).min(1).max(option.max),
  };
}

/** A binding option that is one of `choices`, such as whether guests are emailed. */
export function choiceBinding<const Name extends string, const Choice extends string>(option: {
  name: Name;
  choices: readonly [Choice, ...Choice[]];
  default: NoInfer<Choice>;
}): ChoiceBinding<Name, Choice> {
  return { ...option, type: 'choice', schema: z.enum(option.choices) as z.ZodType<Choice> };
}

/**
 * The owner's choice for `option` among `bindings` (`RunContext.bindings`),
 * read with its schema; none, or one it does not take, reads as its default.
 */
export function bindingOf<Option extends BindingOption>(
  bindings: Record<string, unknown> | undefined,
  option: Option,
): BindingValue<Option> {
  const read = option.schema.safeParse(bindings?.[option.name]);
  return (read.success ? read.data : option.default) as BindingValue<Option>;
}
