import React from 'react';
import {registerRoot, Composition} from 'remotion';
import {ProductReel, defaultProductProps, calculateProductMetadata} from './ProductReel';
import {LifestyleReel, defaultLifestyleProps, calculateLifestyleMetadata, FPS} from './LifestyleReel';

const Root = () => (
  <>
    <Composition
      id="ProductReel"
      component={ProductReel}
      width={1080}
      height={1920}
      fps={30}
      durationInFrames={420}
      defaultProps={defaultProductProps}
      calculateMetadata={calculateProductMetadata}
    />
    <Composition
      id="LifestyleReel"
      component={LifestyleReel}
      width={1080}
      height={1920}
      fps={FPS}
      durationInFrames={FPS}
      defaultProps={defaultLifestyleProps}
      calculateMetadata={calculateLifestyleMetadata}
    />
  </>
);

registerRoot(Root);
