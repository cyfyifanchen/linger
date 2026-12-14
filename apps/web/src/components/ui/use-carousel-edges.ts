import { useEffect, useRef, useState } from "react";

/**
 * Which ends of a horizontal row are in view, and paging by most of a view.
 * `contents` changes whenever the row is rebuilt, so it is measured again.
 */
export function useCarouselEdges(contents: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ atEnd: true, atStart: true });
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const atEnd =
        element.scrollLeft + element.clientWidth >= element.scrollWidth - 1;
      const atStart = element.scrollLeft <= 1;
      setEdges((edges) =>
        edges.atEnd === atEnd && edges.atStart === atStart
          ? edges
          : { atEnd, atStart },
      );
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [contents]);
  return {
    ...edges,
    page(direction: -1 | 1) {
      const element = ref.current;
      element?.scrollBy({
        behavior: "smooth",
        left: direction * element.clientWidth * 0.8,
      });
    },
    ref,
  };
}
