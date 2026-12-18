import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react';

/** Don’t send partial Chinese IME syllables; Enter commits and Escape clears immediately. */
export function useSearchField(initial = '', maxLength = 80) {
  const [value, setValue] = useState(initial);
  const [query, setQuery] = useState(initial.trim());
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (composing || value.trim() === query) return;
    const timer = window.setTimeout(() => setQuery(value.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [value, query, composing]);

  const clear = (): void => {
    setComposing(false);
    setValue('');
    setQuery('');
    inputRef.current?.focus();
  };

  const inputProps: InputHTMLAttributes<HTMLInputElement> = {
    value,
    maxLength,
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: (event) => {
      setValue(event.currentTarget.value);
      setComposing(false);
    },
    onChange: (event) => {
      setValue(event.currentTarget.value);
      if (!event.currentTarget.value.trim()) setQuery('');
    },
    onKeyDown: (event) => {
      if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') setQuery(event.currentTarget.value.trim());
      if (event.key === 'Escape' && value) {
        event.preventDefault();
        event.stopPropagation();
        clear();
      }
    }
  };

  return { value, query, inputRef, inputProps, clear, pending: composing || query !== value.trim() };
}
