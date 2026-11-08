import CategorySections from "./CategorySections";

function Fertilisers({ onCartUpdate, searchQuery = "" }) {
  return (
    <CategorySections
      selectedCategory="fertilisers"
      onCartUpdate={onCartUpdate}
      searchQuery={searchQuery}
    />
  );
}

export default Fertilisers;