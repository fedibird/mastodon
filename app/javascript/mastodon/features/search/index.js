import React from 'react';
import SearchContainer from 'mastodon/features/compose/containers/search_container';
import SearchResultsContainer from 'mastodon/features/compose/containers/search_results_container';

class Search extends React.PureComponent {

  render () {
    return (
      <div className='column search-page'>
        <SearchContainer />
        <div className='drawer__pager'>
          <div className='drawer__inner darker'>
            <SearchResultsContainer />
          </div>
        </div>
      </div>
    );
  }

}

export default Search;
