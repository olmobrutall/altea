import SlideDownTransition, { type SlideDownTransitionProps } from 'react-widgets-up/SlideDownTransition';

/**
 * react-widgets-up's popup transition without its callbacks after unmount: every phase ends in a
 * 'transitionend' listener that is never removed, so closing a popup whose widget is already gone (a calendar
 * left open while navigating away) reads a null node and surfaces as an error modal on the next page.
 *
 * Pass it as `popupTransition` to every react-widgets-up widget that opens a popup.
 */
export class SafeSlideDownTransition extends SlideDownTransition {
  constructor(props: SlideDownTransitionProps) {
    super(props);

    const baseTransitionEnd = this.handleTransitionEnd;
    this.handleTransitionEnd = (node, done) => {
      if (this.nodeRef.current?.firstChild == null)
        return;

      let finished = false;
      baseTransitionEnd(node, () => {
        if (finished)
          return;

        finished = true;
        done();
      });
    };

    const baseSetContainerHeight = this.setContainerHeight;
    this.setContainerHeight = () => {
      if (this.nodeRef.current)
        baseSetContainerHeight();
    };

    const baseClearContainerHeight = this.clearContainerHeight;
    this.clearContainerHeight = elem => {
      if (elem)
        baseClearContainerHeight(elem);
    };
  }
}
