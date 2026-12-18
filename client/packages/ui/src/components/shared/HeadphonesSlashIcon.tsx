import {
  type Icon,
  IconBase,
  IconContext,
  type IconWeight,
} from '@phosphor-icons/react';
import { forwardRef, type ReactElement, useContext, useId } from 'react';

/** Phosphor's Headphones paths (it has no slashed variant): fill, regular. */
const HEADPHONES_FILL =
  'M232,128v56a24,24,0,0,1-24,24H192a24,24,0,0,1-24-24V144a24,24,0,0,1,24-24h23.65a87.71,87.71,0,0,0-87-80H128a88,88,0,0,0-87.64,80H64a24,24,0,0,1,24,24v40a24,24,0,0,1-24,24H48a24,24,0,0,1-24-24V128A104.11,104.11,0,0,1,201.89,54.66,103.41,103.41,0,0,1,232,128Z';
const HEADPHONES =
  'M201.89,54.66A103.43,103.43,0,0,0,128.79,24H128A104,104,0,0,0,24,128v56a24,24,0,0,0,24,24H64a24,24,0,0,0,24-24V144a24,24,0,0,0-24-24H40.36A88,88,0,0,1,128,40h.67a87.71,87.71,0,0,1,87,80H192a24,24,0,0,0-24,24v40a24,24,0,0,0,24,24h16a24,24,0,0,0,24-24V128A103.41,103.41,0,0,0,201.89,54.66ZM64,136a8,8,0,0,1,8,8v40a8,8,0,0,1-8,8H48a8,8,0,0,1-8-8V136Zm152,48a8,8,0,0,1-8,8H192a8,8,0,0,1-8-8V144a8,8,0,0,1,8-8h24Z';

/** The slash, at MicrophoneSlash's angle and 16-unit stroke. */
const SLASH = { x1: 40, y1: 32, x2: 216, y2: 224 };

/** No per-weight glyphs: the one glyph goes in as children instead. */
const NO_WEIGHTS = new Map<IconWeight, ReactElement>();

/**
 * Headphones with a slash, drawn as Phosphor draws MicrophoneSlash: the
 * glyph cut away around the slash. Fill when asked for fill (here or by
 * IconContext), regular for every other weight.
 */
export const HeadphonesSlashIcon: Icon = forwardRef((props, ref) => {
  const maskId = useId();
  const context = useContext(IconContext);
  const weight = props.weight ?? context.weight;
  return (
    <IconBase ref={ref} {...props} weights={NO_WEIGHTS}>
      {props.children}
      <mask id={maskId}>
        <rect width="256" height="256" fill="white" />
        <line
          {...SLASH}
          stroke="black"
          strokeWidth="40"
          strokeLinecap="round"
        />
      </mask>
      <path
        d={weight === 'fill' ? HEADPHONES_FILL : HEADPHONES}
        mask={`url(#${maskId})`}
      />
      <line
        {...SLASH}
        stroke={props.color ?? 'currentColor'}
        strokeWidth="16"
        strokeLinecap="round"
      />
    </IconBase>
  );
});
HeadphonesSlashIcon.displayName = 'HeadphonesSlashIcon';
