import * as React from 'react';
import gsap from 'gsap';
import { ScrollToPlugin } from 'gsap/ScrollToPlugin';

gsap.registerPlugin(ScrollToPlugin);

export { gsap, ScrollToPlugin };

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function useCursorPulse(
  cursorRef: React.RefObject<HTMLElement | null>,
  active: boolean
): void {
  React.useLayoutEffect(() => {
    if (!active || !cursorRef.current) return undefined;
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      if (!cursorRef.current) return;
      gsap.to(cursorRef.current, {
        opacity: 0.25,
        scaleY: 0.8,
        duration: 0.52,
        repeat: -1,
        yoyo: true,
        ease: 'sine.inOut',
      });
    });
    return () => mm.revert();
  }, [active, cursorRef]);
}

export function useStaggerReveal(
  listRef: React.RefObject<HTMLElement | null>,
  opts: { y: number; duration: number; stagger: number }
): void {
  React.useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    const mm = gsap.matchMedia();
    mm.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.from(Array.from(list.children), {
        y: opts.y,
        opacity: 0,
        duration: opts.duration,
        stagger: opts.stagger,
        ease: 'power2.out',
        clearProps: 'transform,opacity',
      });
    });
    return () => mm.revert();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

interface UseGsapDetailsOptions {
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  lazy?: boolean;
}

/**
 * GSAP-powered smooth height & chevron disclosure for native `<details>` elements.
 * Works identically across Chrome, Firefox, and Safari without `interpolate-size`.
 */
export function useGsapDetails(options?: UseGsapDetailsOptions) {
  const detailsRef = React.useRef<HTMLDetailsElement>(null);
  const bodyRef = React.useRef<HTMLDivElement>(null);
  const chevronRef = React.useRef<SVGSVGElement>(null);
  const isClosingRef = React.useRef(false);
  const prevControlledRef = React.useRef(options?.controlledOpen);
  const onOpenChangeRef = React.useRef(options?.onOpenChange);
  onOpenChangeRef.current = options?.onOpenChange;

  const lazy = Boolean(options?.lazy);
  const [isContentMounted, setIsContentMounted] = React.useState(
    () => !lazy || Boolean(options?.controlledOpen)
  );
  const pendingOpenAnimRef = React.useRef(false);
  const wasOpenRef = React.useRef(Boolean(options?.controlledOpen));

  const animateOpen = React.useCallback(() => {
    const body = bodyRef.current;
    const chevron = chevronRef.current;
    const reduced = prefersReducedMotion();

    if (chevron) {
      gsap.to(chevron, {
        rotate: 90,
        duration: reduced ? 0.08 : 0.2,
        ease: 'power2.out',
        overwrite: 'auto',
      });
    }

    if (!body) return;
    gsap.killTweensOf(body);
    gsap.set(body, { clearProps: 'height,opacity,overflow' });
    const targetHeight = body.scrollHeight;
    if (reduced) {
      gsap.fromTo(
        body,
        { opacity: 0 },
        { opacity: 1, duration: 0.1, clearProps: 'opacity,height,overflow' }
      );
      return;
    }

    gsap.fromTo(
      body,
      { height: 0, opacity: 0, overflow: 'hidden' },
      {
        height: targetHeight,
        opacity: 1,
        duration: 0.26,
        ease: 'power2.out',
        clearProps: 'height,opacity,overflow',
      }
    );
  }, []);

  const openOrMountBody = React.useCallback(() => {
    if (lazy && !isContentMounted) {
      pendingOpenAnimRef.current = true;
      setIsContentMounted(true);
    } else {
      animateOpen();
    }
  }, [animateOpen, isContentMounted, lazy]);

  const animateClose = React.useCallback(() => {
    const details = detailsRef.current;
    const body = bodyRef.current;
    const chevron = chevronRef.current;
    if (!details || !details.open) return;

    const reduced = prefersReducedMotion();
    isClosingRef.current = true;

    if (chevron) {
      gsap.to(chevron, {
        rotate: 0,
        duration: reduced ? 0.08 : 0.18,
        ease: 'power2.inOut',
        overwrite: 'auto',
      });
    }

    const finishClose = () => {
      isClosingRef.current = false;
      details.open = false;
      wasOpenRef.current = false;
      if (lazy) setIsContentMounted(false);
      onOpenChangeRef.current?.(false);
    };

    if (!body) {
      finishClose();
      return;
    }

    gsap.killTweensOf(body);
    const currentHeight = body.offsetHeight;

    gsap.fromTo(
      body,
      { height: currentHeight, overflow: 'hidden' },
      {
        height: reduced ? currentHeight : 0,
        opacity: 0,
        duration: reduced ? 0.08 : 0.2,
        ease: 'power2.in',
        onComplete: () => {
          gsap.set(body, { clearProps: 'height,opacity,overflow' });
          finishClose();
        },
      }
    );
  }, [lazy]);

  React.useLayoutEffect(() => {
    if (!isContentMounted || !pendingOpenAnimRef.current) return;
    pendingOpenAnimRef.current = false;
    animateOpen();
  }, [isContentMounted, animateOpen]);

  React.useEffect(() => {
    return () => {
      if (bodyRef.current) gsap.killTweensOf(bodyRef.current);
      if (chevronRef.current) gsap.killTweensOf(chevronRef.current);
    };
  }, []);

  React.useEffect(() => {
    if (options?.controlledOpen === undefined) return;
    const details = detailsRef.current;
    if (!details) return;

    const prev = prevControlledRef.current;
    prevControlledRef.current = options.controlledOpen;
    if (prev === options.controlledOpen) return;

    if (options.controlledOpen && !details.open) {
      details.open = true;
      wasOpenRef.current = true;
      openOrMountBody();
    } else if (!options.controlledOpen && details.open) {
      animateClose();
    }
  }, [animateClose, openOrMountBody, options?.controlledOpen]);

  React.useLayoutEffect(() => {
    if (detailsRef.current?.open && chevronRef.current) {
      gsap.set(chevronRef.current, { rotate: 90 });
    }
  }, []);

  const handleSummaryClick = React.useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      const details = detailsRef.current;
      if (!details) return;

      if (isClosingRef.current) {
        e.preventDefault();
        isClosingRef.current = false;
        gsap.killTweensOf(bodyRef.current);
        details.open = true;
        wasOpenRef.current = true;
        openOrMountBody();
        onOpenChangeRef.current?.(true);
        return;
      }

      if (details.open) {
        e.preventDefault();
        animateClose();
      }
    },
    [animateClose, openOrMountBody]
  );

  const handleToggle = React.useCallback(() => {
    const details = detailsRef.current;
    if (!details || isClosingRef.current) return;
    if (details.open) {
      if (wasOpenRef.current) return;
      wasOpenRef.current = true;
      openOrMountBody();
      onOpenChangeRef.current?.(true);
    } else {
      if (!wasOpenRef.current) return;
      wasOpenRef.current = false;
      if (bodyRef.current) {
        gsap.killTweensOf(bodyRef.current);
        gsap.set(bodyRef.current, { clearProps: 'height,opacity,overflow' });
      }
      if (chevronRef.current) {
        gsap.killTweensOf(chevronRef.current);
        gsap.set(chevronRef.current, { rotate: 0 });
      }
      if (lazy) {
        pendingOpenAnimRef.current = false;
        setIsContentMounted(false);
      }
      onOpenChangeRef.current?.(false);
    }
  }, [lazy, openOrMountBody]);

  return {
    detailsRef,
    bodyRef,
    chevronRef,
    handleSummaryClick,
    handleToggle,
    isContentMounted,
  };
}
