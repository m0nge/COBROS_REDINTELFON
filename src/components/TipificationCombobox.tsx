import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import {
  filterTelegestionTipifications,
  getTelegestionTipificationLabel,
  telegestionOutcome,
  type TelegestionOutcome,
} from '../../shared/telegestion';

const OUTCOME_TAGS: Record<TelegestionOutcome, { label: string; className: string }> = {
  payment: { label: 'Pago', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  promise: { label: 'Promesa', className: 'bg-sky-500/15 text-sky-300 border-sky-500/30' },
  reschedule: { label: 'Reprogramar', className: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  close: { label: 'Cierra cliente', className: 'bg-slate-500/20 text-slate-300 border-slate-500/40' },
  escalate: { label: 'Escalar', className: 'bg-rose-500/15 text-rose-300 border-rose-500/30' },
};

function highlight(label: string, query: string) {
  const term = query.trim();
  if (!term) return label;
  const index = label.toLocaleLowerCase().indexOf(term.toLocaleLowerCase());
  if (index < 0) return label;
  return (
    <>
      {label.slice(0, index)}
      <mark className="rounded bg-violet-500/30 px-0.5 text-violet-100">{label.slice(index, index + term.length)}</mark>
      {label.slice(index + term.length)}
    </>
  );
}

interface TipificationComboboxProps {
  value: string;
  onSelect: (code: string) => void;
  isOptionDisabled?: (code: string) => boolean;
}

/**
 * Search box and list in one field. Typed text only filters the list; the
 * value changes only when the agent picks an option.
 */
export function TipificationCombobox({ value, onSelect, isOptionDisabled }: TipificationComboboxProps) {
  const listId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const options = useMemo(() => filterTelegestionTipifications(query), [query]);
  const selectedLabel = value ? getTelegestionTipificationLabel(value) : '';
  const selectedTag = value ? telegestionOutcome(value, 'S') : null;

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  const openList = () => {
    setOpen(true);
    setActiveIndex(-1);
  };
  const closeList = () => {
    setOpen(false);
    setQuery('');
    setActiveIndex(-1);
  };
  const choose = (code: string) => {
    if (isOptionDisabled?.(code)) return;
    onSelect(code);
    closeList();
    inputRef.current?.blur();
  };
  const moveActive = (step: number) => {
    if (options.length === 0) return;
    let next = activeIndex;
    for (let tries = 0; tries < options.length; tries += 1) {
      next = (next + step + options.length) % options.length;
      if (!isOptionDisabled?.(options[next].code)) break;
    }
    setActiveIndex(next);
  };

  return (
    <div className="relative">
      <div
        className={`group flex items-center gap-2 rounded-xl border bg-slate-950/60 px-3 transition-all ${
          open
            ? 'border-violet-400/70 ring-2 ring-violet-500/30 shadow-lg shadow-violet-900/30'
            : 'border-slate-700/80 hover:border-violet-500/50'
        }`}
        onMouseDown={(event) => {
          if (event.target !== inputRef.current) {
            event.preventDefault();
            inputRef.current?.focus();
            openList();
          }
        }}
      >
        <Search className={`h-4 w-4 shrink-0 ${open ? 'text-violet-300' : 'text-slate-500'}`} />
        {!open && value ? (
          <span className="pointer-events-none absolute left-9 right-10 flex min-w-0 items-center gap-2 text-sm">
            <span className="rounded-md bg-violet-600/80 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white">{value}</span>
            <span className="truncate font-semibold text-slate-100">{selectedLabel}</span>
            {selectedTag && (
              <span className={`hidden shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold sm:inline ${OUTCOME_TAGS[selectedTag].className}`}>
                {OUTCOME_TAGS[selectedTag].label}
              </span>
            )}
          </span>
        ) : null}
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-label="Tipo de gestión"
          aria-activedescendant={open && activeIndex >= 0 ? `${listId}-${activeIndex}` : undefined}
          autoComplete="off"
          value={open ? query : ''}
          placeholder={open || !value ? 'Busca por código o descripción…' : ''}
          onFocus={openList}
          onClick={() => !open && openList()}
          onBlur={closeList}
          onChange={(event) => {
            setQuery(event.target.value);
            setOpen(true);
            setActiveIndex(-1);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              if (!open) openList();
              moveActive(1);
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              moveActive(-1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              if (open && activeIndex >= 0 && options[activeIndex]) choose(options[activeIndex].code);
            } else if (event.key === 'Escape') {
              closeList();
              inputRef.current?.blur();
            }
          }}
          className="min-w-0 flex-1 bg-transparent py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
        />
        {open && query ? (
          <button
            type="button"
            aria-label="Limpiar búsqueda"
            onMouseDown={(event) => {
              event.preventDefault();
              setQuery('');
              setActiveIndex(-1);
            }}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        ) : null}
        <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180 text-violet-300' : ''}`} />
      </div>

      {open && (
        <div className="absolute z-40 mt-2 w-full overflow-hidden rounded-xl border border-violet-500/30 bg-slate-950/95 shadow-2xl shadow-black/60 backdrop-blur">
          <div className="flex items-center justify-between border-b border-slate-800 px-3 py-1.5 text-[10px] uppercase tracking-wider text-slate-500">
            <span>{options.length} de 44 tipificaciones</span>
            <span>Haz clic para elegir</span>
          </div>
          <ul id={listId} ref={listRef} role="listbox" className="max-h-72 overflow-y-auto py-1">
            {options.length === 0 ? (
              <li className="px-3 py-6 text-center text-xs text-slate-400">
                Ninguna tipificación coincide con “{query.trim()}”.
              </li>
            ) : options.map(({ code, label }, index) => {
              const disabled = Boolean(isOptionDisabled?.(code));
              const selected = code === value;
              const tag = OUTCOME_TAGS[telegestionOutcome(code, 'S') || 'reschedule'];
              return (
                <li
                  key={code}
                  id={`${listId}-${index}`}
                  data-index={index}
                  role="option"
                  aria-selected={selected}
                  aria-disabled={disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => !disabled && setActiveIndex(index)}
                  onClick={() => choose(code)}
                  className={`mx-1 flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-xs transition-colors ${
                    disabled
                      ? 'cursor-not-allowed opacity-40'
                      : index === activeIndex
                        ? 'cursor-pointer bg-violet-600/25 text-white'
                        : 'cursor-pointer text-slate-200 hover:bg-slate-800/80'
                  }`}
                >
                  <span className={`w-11 shrink-0 rounded-md px-1.5 py-0.5 text-center font-mono text-[11px] font-bold ${
                    selected ? 'bg-violet-600 text-white' : 'bg-slate-800 text-violet-200'
                  }`}>
                    {highlight(code, query)}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-medium">{highlight(label, query)}</span>
                  <span className={`hidden shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold sm:inline ${tag.className}`}>
                    {tag.label}
                  </span>
                  {selected && <Check className="h-4 w-4 shrink-0 text-violet-300" />}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
